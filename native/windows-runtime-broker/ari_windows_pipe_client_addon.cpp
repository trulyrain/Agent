#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <winternl.h>

#include <node_api.h>

#include <array>
#include <cstdint>
#include <cstring>
#include <vector>

namespace {

constexpr wchar_t kPipeName[] = L"\\\\.\\pipe\\AriRuntimeBroker-v2";
constexpr std::array<std::uint8_t, 9> kProbeRequest = {
    'A', 'R', 'I', '2', 'P', 'R', 'O', 'B', 'E'};
constexpr std::array<std::uint8_t, 9> kPrepareSyntheticRequest = {
    'A', 'R', 'I', '2', 'P', 'R', 'E', 'P', '0'};
constexpr std::array<std::uint8_t, 9> kResumeSyntheticRequest = {
    'A', 'R', 'I', '2', 'R', 'E', 'S', 'U', 'M'};
constexpr std::array<std::uint8_t, 9> kTerminateSyntheticRequest = {
    'A', 'R', 'I', '2', 'T', 'E', 'R', 'M', 'I'};
constexpr std::array<std::uint8_t, 9> kQuerySyntheticRequest = {
    'A', 'R', 'I', '2', 'Q', 'U', 'E', 'R', 'Y'};
constexpr DWORD kIoTimeoutMs = 5000;

struct ProbeReceipt {
  char magic[8];
  std::uint32_t version;
  std::uint32_t flags;
  std::uint32_t broker_process_id;
  std::uint32_t client_process_id;
  std::uint64_t broker_creation_time;
  std::uint64_t client_creation_time;
  std::uint32_t failure_stage;
};

struct ControllerCommandRequest {
  std::uint8_t controller_id[32];
  std::uint8_t arm_nonce[32];
  std::uint32_t expected_controller_version;
  std::uint32_t reserved[7];
};

// The public Windows SDK exposes only a compatibility subset of
// SYSTEM_PROCESS_INFORMATION. These leading fields are the stable native
// layout returned by SystemProcessInformation on the supported x64 build.
struct SystemProcessIdentityHeader {
  ULONG next_entry_offset;
  ULONG number_of_threads;
  LARGE_INTEGER working_set_private_size;
  ULONG hard_fault_count;
  ULONG number_of_threads_high_watermark;
  ULONGLONG cycle_time;
  LARGE_INTEGER create_time;
  LARGE_INTEGER user_time;
  LARGE_INTEGER kernel_time;
  UNICODE_STRING image_name;
  LONG base_priority;
  HANDLE unique_process_id;
  HANDLE inherited_from_unique_process_id;
};

static_assert(sizeof(ProbeReceipt) == 48,
              "The Broker probe receipt ABI changed unexpectedly.");
static_assert(sizeof(ControllerCommandRequest) == 96,
              "The Broker controller request ABI changed unexpectedly.");
static_assert(offsetof(SystemProcessIdentityHeader, create_time) == 32,
              "The native process snapshot creation-time offset changed.");
static_assert(offsetof(SystemProcessIdentityHeader, unique_process_id) == 80,
              "The native process snapshot PID offset changed.");

class unique_handle {
 public:
  explicit unique_handle(HANDLE value = nullptr) noexcept : value_(value) {}
  unique_handle(const unique_handle&) = delete;
  unique_handle& operator=(const unique_handle&) = delete;
  unique_handle(unique_handle&& other) noexcept : value_(other.release()) {}
  unique_handle& operator=(unique_handle&& other) noexcept {
    if (this != &other) reset(other.release());
    return *this;
  }
  ~unique_handle() { reset(); }
  HANDLE release() noexcept {
    HANDLE value = value_;
    value_ = nullptr;
    return value;
  }
  void reset(HANDLE value = nullptr) noexcept {
    if (value_ != nullptr && value_ != INVALID_HANDLE_VALUE) {
      CloseHandle(value_);
    }
    value_ = value;
  }
  HANDLE get() const noexcept { return value_; }
  explicit operator bool() const noexcept {
    return value_ != nullptr && value_ != INVALID_HANDLE_VALUE;
  }

 private:
  HANDLE value_;
};

napi_value fail(napi_env env, const char* code) {
  napi_throw_error(env, code,
                   "The authenticated Windows Runtime Broker request failed safely.");
  return nullptr;
}

bool write_exact(HANDLE pipe, const void* input, DWORD bytes) {
  DWORD transferred = 0;
  return WriteFile(pipe, input, bytes, &transferred, nullptr) != FALSE &&
         transferred == bytes;
}

bool read_exact(HANDLE pipe, void* output, DWORD bytes) {
  DWORD transferred = 0;
  return ReadFile(pipe, output, bytes, &transferred, nullptr) != FALSE &&
         transferred == bytes;
}

bool exchange(const std::array<std::uint8_t, 9>& command,
              const void* payload, DWORD payload_bytes, void* receipt,
              DWORD receipt_bytes) {
  const ULONGLONG deadline = GetTickCount64() + kIoTimeoutMs;
  unique_handle pipe;
  while (GetTickCount64() < deadline) {
    if (WaitNamedPipeW(kPipeName, 100)) {
      pipe.reset(CreateFileW(
          kPipeName, GENERIC_READ | GENERIC_WRITE, 0, nullptr, OPEN_EXISTING,
          FILE_ATTRIBUTE_NORMAL | SECURITY_SQOS_PRESENT |
              SECURITY_IMPERSONATION,
          nullptr));
      if (pipe) break;
      const DWORD open_error = GetLastError();
      if (open_error != ERROR_PIPE_BUSY &&
          open_error != ERROR_FILE_NOT_FOUND) {
        return false;
      }
    } else {
      const DWORD wait_error = GetLastError();
      if (wait_error != ERROR_SEM_TIMEOUT &&
          wait_error != ERROR_FILE_NOT_FOUND &&
          wait_error != ERROR_PIPE_BUSY) {
        return false;
      }
    }
    Sleep(5);
  }
  if (!pipe ||
      !write_exact(pipe.get(), command.data(),
                   static_cast<DWORD>(command.size()))) {
    return false;
  }
  if (payload_bytes != 0 &&
      !write_exact(pipe.get(), payload, payload_bytes)) {
    return false;
  }
  return read_exact(pipe.get(), receipt, receipt_bytes);
}

napi_value copied_buffer(napi_env env, const void* bytes, std::size_t size,
                         const char* error_code) {
  napi_value result = nullptr;
  void* copied = nullptr;
  const napi_status status =
      napi_create_buffer_copy(env, size, bytes, &copied, &result);
  if (status != napi_ok || result == nullptr || copied == nullptr) {
    return fail(env, error_code);
  }
  return result;
}

napi_value probe_receipt(napi_env env, napi_callback_info info) {
  std::size_t argc = 1;
  napi_value args[1]{};
  if (napi_get_cb_info(env, info, &argc, args, nullptr, nullptr) != napi_ok ||
      argc != 0) {
    return fail(env, "probe_invalid");
  }
  ProbeReceipt receipt{};
  if (!exchange(kProbeRequest, nullptr, 0, &receipt,
                static_cast<DWORD>(sizeof(receipt)))) {
    SecureZeroMemory(&receipt, sizeof(receipt));
    return fail(env, "probe_unavailable");
  }
  napi_value result =
      copied_buffer(env, &receipt, sizeof(receipt), "probe_internal_error");
  SecureZeroMemory(&receipt, sizeof(receipt));
  return result;
}

napi_value prepare_synthetic_receipt(napi_env env, napi_callback_info info) {
  std::size_t argc = 1;
  napi_value args[1]{};
  if (napi_get_cb_info(env, info, &argc, args, nullptr, nullptr) != napi_ok ||
      argc != 0) {
    return fail(env, "controller_invalid");
  }
  std::array<std::uint8_t, 192> receipt{};
  if (!exchange(kPrepareSyntheticRequest, nullptr, 0, receipt.data(),
                static_cast<DWORD>(receipt.size()))) {
    SecureZeroMemory(receipt.data(), receipt.size());
    return fail(env, "controller_unavailable");
  }
  napi_value result = copied_buffer(env, receipt.data(), receipt.size(),
                                    "controller_internal_error");
  SecureZeroMemory(receipt.data(), receipt.size());
  return result;
}

bool buffer_argument(napi_env env, napi_value value, void*& data,
                     std::size_t& bytes) {
  bool is_buffer = false;
  return napi_is_buffer(env, value, &is_buffer) == napi_ok && is_buffer &&
         napi_get_buffer_info(env, value, &data, &bytes) == napi_ok;
}

napi_value controller_command_receipt(
    napi_env env, napi_callback_info info,
    const std::array<std::uint8_t, 9>& command, bool requires_nonce) {
  std::size_t argc = 3;
  napi_value args[3]{};
  if (napi_get_cb_info(env, info, &argc, args, nullptr, nullptr) != napi_ok ||
      argc != (requires_nonce ? 3u : 2u)) {
    return fail(env, "controller_invalid");
  }
  void* controller_id = nullptr;
  std::size_t controller_id_bytes = 0;
  if (!buffer_argument(env, args[0], controller_id, controller_id_bytes) ||
      controller_id_bytes != 32) {
    return fail(env, "controller_invalid");
  }
  ControllerCommandRequest request{};
  std::memcpy(request.controller_id, controller_id, 32);
  napi_value version_value = args[requires_nonce ? 2 : 1];
  if (requires_nonce) {
    void* nonce = nullptr;
    std::size_t nonce_bytes = 0;
    if (!buffer_argument(env, args[1], nonce, nonce_bytes) ||
        nonce_bytes != 32) {
      SecureZeroMemory(&request, sizeof(request));
      return fail(env, "controller_invalid");
    }
    std::memcpy(request.arm_nonce, nonce, 32);
  }
  if (napi_get_value_uint32(env, version_value,
                            &request.expected_controller_version) != napi_ok ||
      request.expected_controller_version == 0) {
    SecureZeroMemory(&request, sizeof(request));
    return fail(env, "controller_invalid");
  }
  std::array<std::uint8_t, 192> receipt{};
  const bool exchanged =
      exchange(command, &request, static_cast<DWORD>(sizeof(request)),
               receipt.data(), static_cast<DWORD>(receipt.size()));
  SecureZeroMemory(&request, sizeof(request));
  if (!exchanged) {
    SecureZeroMemory(receipt.data(), receipt.size());
    return fail(env, "controller_unavailable");
  }
  napi_value result = copied_buffer(env, receipt.data(), receipt.size(),
                                    "controller_internal_error");
  SecureZeroMemory(receipt.data(), receipt.size());
  return result;
}

napi_value resume_synthetic_receipt(napi_env env, napi_callback_info info) {
  return controller_command_receipt(env, info, kResumeSyntheticRequest, true);
}

napi_value terminate_synthetic_receipt(napi_env env, napi_callback_info info) {
  return controller_command_receipt(env, info, kTerminateSyntheticRequest,
                                    false);
}

napi_value query_synthetic_receipt(napi_env env, napi_callback_info info) {
  return controller_command_receipt(env, info, kQuerySyntheticRequest, false);
}

bool system_process_identity_alive(std::uint32_t process_id,
                                   std::uint64_t expected_creation_time,
                                   bool& result) {
  using query_system_information = NTSTATUS(NTAPI*)(
      SYSTEM_INFORMATION_CLASS, PVOID, ULONG, PULONG);
  const HMODULE ntdll = GetModuleHandleW(L"ntdll.dll");
  const auto query = ntdll == nullptr
                         ? nullptr
                         : reinterpret_cast<query_system_information>(
                               GetProcAddress(ntdll, "NtQuerySystemInformation"));
  if (query == nullptr) return false;
  constexpr NTSTATUS kStatusInfoLengthMismatch =
      static_cast<NTSTATUS>(0xC0000004L);
  constexpr ULONG kMaximumSnapshotBytes = 16 * 1024 * 1024;
  ULONG requested = 256 * 1024;
  std::vector<std::uint8_t> snapshot;
  NTSTATUS status = kStatusInfoLengthMismatch;
  while (status == kStatusInfoLengthMismatch &&
         requested <= kMaximumSnapshotBytes) {
    snapshot.resize(requested);
    ULONG required = 0;
    status = query(SystemProcessInformation, snapshot.data(), requested,
                   &required);
    if (status == kStatusInfoLengthMismatch) {
      requested =
          required > requested ? required : requested * 2;
    }
  }
  if (status < 0 || snapshot.empty()) return false;
  std::size_t offset = 0;
  while (offset + sizeof(SystemProcessIdentityHeader) <= snapshot.size()) {
    const auto* process = reinterpret_cast<const SystemProcessIdentityHeader*>(
        snapshot.data() + offset);
    const auto candidate =
        static_cast<std::uint64_t>(
            reinterpret_cast<std::uintptr_t>(process->unique_process_id));
    if (candidate == process_id) {
      result = static_cast<std::uint64_t>(process->create_time.QuadPart) ==
               expected_creation_time;
      SecureZeroMemory(snapshot.data(), snapshot.size());
      return true;
    }
    if (process->next_entry_offset == 0) break;
    if (process->next_entry_offset >
        snapshot.size() - offset) {
      SecureZeroMemory(snapshot.data(), snapshot.size());
      return false;
    }
    offset += process->next_entry_offset;
  }
  SecureZeroMemory(snapshot.data(), snapshot.size());
  result = false;
  return true;
}

napi_value process_identity_alive(napi_env env, napi_callback_info info) {
  std::size_t argc = 2;
  napi_value args[2]{};
  std::uint32_t process_id = 0;
  std::uint64_t expected_creation_time = 0;
  bool lossless = false;
  if (napi_get_cb_info(env, info, &argc, args, nullptr, nullptr) != napi_ok ||
      argc != 2 ||
      napi_get_value_uint32(env, args[0], &process_id) != napi_ok ||
      process_id == 0 ||
      napi_get_value_bigint_uint64(env, args[1], &expected_creation_time,
                                   &lossless) != napi_ok ||
      !lossless || expected_creation_time == 0) {
    return fail(env, "controller_invalid");
  }
  unique_handle process(
      OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, process_id));
  if (!process) {
    bool alive = false;
    if (!system_process_identity_alive(process_id, expected_creation_time,
                                       alive)) {
      return fail(env, "controller_process_probe_failed");
    }
    napi_value result = nullptr;
    napi_get_boolean(env, alive, &result);
    return result;
  }
  FILETIME created{}, exited{}, kernel{}, user{};
  if (!GetProcessTimes(process.get(), &created, &exited, &kernel, &user)) {
    return fail(env, "controller_process_probe_failed");
  }
  ULARGE_INTEGER combined{};
  combined.LowPart = created.dwLowDateTime;
  combined.HighPart = created.dwHighDateTime;
  napi_value result = nullptr;
  if (napi_get_boolean(env, combined.QuadPart == expected_creation_time,
                       &result) != napi_ok) {
    return fail(env, "controller_internal_error");
  }
  return result;
}

}  // namespace

NAPI_MODULE_INIT() {
  napi_property_descriptor descriptors[] = {
      {"probeReceipt", nullptr, probe_receipt, nullptr, nullptr, nullptr,
       napi_default, nullptr},
      {"prepareSyntheticReceipt", nullptr, prepare_synthetic_receipt, nullptr,
       nullptr, nullptr, napi_default, nullptr},
      {"resumeSyntheticReceipt", nullptr, resume_synthetic_receipt, nullptr,
       nullptr, nullptr, napi_default, nullptr},
      {"terminateSyntheticReceipt", nullptr, terminate_synthetic_receipt,
       nullptr, nullptr, nullptr, napi_default, nullptr},
      {"querySyntheticReceipt", nullptr, query_synthetic_receipt, nullptr,
       nullptr, nullptr, napi_default, nullptr},
      {"processIdentityAlive", nullptr, process_identity_alive, nullptr,
       nullptr, nullptr, napi_default, nullptr},
  };
  if (napi_define_properties(env, exports,
                             sizeof(descriptors) / sizeof(descriptors[0]),
                             descriptors) != napi_ok) {
    napi_throw_error(env, "probe_internal_error",
                     "The Windows Runtime Broker native client failed to initialize.");
    return nullptr;
  }
  return exports;
}
