#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <bcrypt.h>
#include <sddl.h>
#include <userenv.h>
#include <winsvc.h>

#include <array>
#include <algorithm>
#include <atomic>
#include <chrono>
#include <cstdint>
#include <cstring>
#include <iostream>
#include <limits>
#include <memory>
#include <mutex>
#include <string>
#include <string_view>
#include <thread>
#include <vector>

namespace {

constexpr wchar_t kServiceName[] = L"AriRuntimeBroker";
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
constexpr std::array<std::uint8_t, 9> kRunCodexRequest = {
    'A', 'R', 'I', '2', 'R', 'U', 'N', '0', '0'};
constexpr std::array<std::uint8_t, 9> kRunTerminalRequest = {
    'A', 'R', 'I', '2', 'T', 'E', 'R', 'M', '0'};
constexpr std::array<std::uint8_t, 9> kRunMcpRequest = {
    'A', 'R', 'I', '2', 'M', 'C', 'P', '1', '0'};
constexpr DWORD kIoTimeoutMs = 5000;
constexpr DWORD kRuntimeTimeoutMs = 10 * 60 * 1000;
constexpr DWORD kAcceptPollMs = 250;
constexpr ULONGLONG kSyntheticHeartbeatTimeoutMs = 5000;
constexpr DWORD kSyntheticExitCode = 0x41524931;
constexpr std::size_t kMaximumSyntheticControllers = 16;
constexpr std::size_t kRuntimeControlBytes = 832;
constexpr std::size_t kRuntimeDataHeaderBytes = 48;
constexpr std::size_t kMaximumRuntimeFrameBytes = 1024 * 1024;
constexpr std::size_t kMaximumRuntimePromptBytes = 16 * 1024 * 1024;
constexpr std::size_t kMaximumWorkspacePathBytes = 32 * 1024;
constexpr DWORD kRuntimeCancelExitCode = 0x41524932;
constexpr DWORD kTerminalTerminateExitCode = 0x41524933;
constexpr std::size_t kTerminalControlBytes = 1024;
constexpr std::size_t kTerminalDataHeaderBytes = 48;
constexpr std::size_t kMaximumTerminalFrameBytes = 1024 * 1024;
constexpr std::size_t kMcpControlBytes = 1536;
constexpr std::size_t kMcpDataHeaderBytes = 48;
constexpr std::size_t kMaximumMcpFrameBytes = 2 * 1024 * 1024;
constexpr std::size_t kMaximumMcpCredentialBytes = 64 * 1024;
constexpr DWORD kMcpTerminateExitCode = 0x41524934;

extern "C" BOOLEAN NTAPI SystemFunction036(PVOID, ULONG);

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

struct ControllerReceipt {
  char magic[8];
  std::uint32_t version;
  std::uint32_t operation;
  std::uint32_t status;
  std::uint32_t flags;
  std::uint32_t broker_process_id;
  std::uint32_t client_process_id;
  std::uint32_t root_process_id;
  std::uint32_t state;
  std::uint32_t controller_version;
  std::uint32_t active_process_count;
  std::uint64_t broker_creation_time;
  std::uint64_t client_creation_time;
  std::uint64_t root_creation_time;
  std::uint8_t controller_id[32];
  std::uint8_t arm_nonce[32];
  std::uint8_t empty_proof[32];
  std::uint32_t failure_stage;
  std::uint32_t reserved[5];
};

#pragma pack(push, 1)
struct RuntimeLaunchRequest {
  char magic[8];
  std::uint32_t version;
  std::uint32_t generation;
  std::uint32_t flags;
  std::uint32_t reasoning;
  std::uint64_t prompt_byte_count;
  std::uint32_t workspace_byte_count;
  std::uint32_t reserved;
  std::uint8_t bundle_manifest_hash[32];
  std::uint8_t workspace_hash[32];
  std::uint8_t prompt_hash[32];
  std::uint8_t launch_nonce_hash[32];
  std::uint8_t launch_binding_hash[32];
  char session_id[201];
  char bundle_id[201];
  char model[201];
  std::uint8_t reserved_tail[29];
};

struct TerminalLaunchRequest {
  char magic[8];
  std::uint32_t version;
  std::uint32_t generation;
  std::uint32_t workspace_binding_revision;
  std::uint32_t columns;
  std::uint32_t rows;
  std::uint32_t workspace_byte_count;
  std::uint32_t relative_cwd_byte_count;
  std::uint32_t reserved;
  std::uint8_t workspace_hash[32];
  std::uint8_t relative_cwd_hash[32];
  std::uint8_t launch_nonce_hash[32];
  std::uint8_t launch_binding_hash[32];
  char terminal_session_id[201];
  char project_id[201];
  char workspace_binding_id[201];
  char shell_profile_id[201];
  std::uint8_t reserved_tail[52];
};

struct McpLaunchRequest {
  char magic[8];
  std::uint32_t version;
  std::uint32_t purpose;
  std::uint32_t attempt_generation;
  std::uint32_t workspace_access;
  std::uint32_t workspace_byte_count;
  std::uint32_t credential_count;
  std::uint64_t command_catalog_revision;
  std::uint64_t capability_registry_revision;
  std::uint64_t configuration_revision;
  std::uint64_t runtime_revision;
  std::uint64_t input_byte_count;
  std::uint8_t bundle_manifest_hash[32];
  std::uint8_t policy_hash[32];
  std::uint8_t workspace_hash[32];
  std::uint8_t input_hash[32];
  std::uint8_t credential_slot_set_hash[32];
  std::uint8_t launch_nonce_hash[32];
  std::uint8_t launch_binding_hash[32];
  char invocation_id[201];
  char command_ref[201];
  char command_catalog_id[201];
  char bundle_id[201];
  char tool_id[201];
  std::uint8_t reserved_tail[235];
};

#pragma pack(pop)

static_assert(sizeof(ProbeReceipt) == 48, "Probe receipt ABI changed.");
static_assert(sizeof(ControllerCommandRequest) == 96,
              "Controller request ABI changed.");
static_assert(sizeof(ControllerReceipt) == 192,
              "Controller receipt ABI changed.");
static_assert(sizeof(RuntimeLaunchRequest) == kRuntimeControlBytes,
              "Runtime launch request ABI changed.");
static_assert(sizeof(TerminalLaunchRequest) == kTerminalControlBytes,
              "Terminal launch request ABI changed.");
static_assert(sizeof(McpLaunchRequest) == kMcpControlBytes,
              "MCP launch request ABI changed.");

enum class controller_state : std::uint32_t {
  armed_suspended = 1,
  running = 2,
  terminating = 3,
  empty = 4,
};

enum class controller_operation : std::uint32_t {
  prepare = 1,
  resume = 2,
  terminate = 3,
  query = 4,
};

enum class controller_status : std::uint32_t {
  ok = 0,
  invalid_request = 1,
  not_found = 2,
  conflict = 3,
  process_failure = 4,
  capacity = 5,
  authentication_failed = 6,
};

ProbeReceipt probe_receipt(std::uint32_t flags, DWORD broker_process_id,
                           DWORD client_process_id,
                           std::uint64_t broker_creation_time,
                           std::uint64_t client_creation_time,
                           std::uint32_t failure_stage) {
  // Value-initialize the entire representation, including tail padding, so
  // the fixed binary receipt never discloses uninitialized service memory.
  ProbeReceipt receipt{};
  std::memcpy(receipt.magic, "ARIPROBE", sizeof(receipt.magic));
  receipt.version = 5;
  receipt.flags = flags;
  receipt.broker_process_id = broker_process_id;
  receipt.client_process_id = client_process_id;
  receipt.broker_creation_time = broker_creation_time;
  receipt.client_creation_time = client_creation_time;
  receipt.failure_stage = failure_stage;
  return receipt;
}

constexpr std::uint32_t kFlagExplicitDacl = 1u << 0;
constexpr std::uint32_t kFlagRemoteRejected = 1u << 1;
constexpr std::uint32_t kFlagClientSidVerified = 1u << 2;
constexpr std::uint32_t kFlagClientProcessVerified = 1u << 3;
constexpr std::uint32_t kFlagRestrictedServiceSid = 1u << 4;
constexpr std::uint32_t kFlagRestrictedClientToken = 1u << 5;
constexpr std::uint32_t kFlagRestrictedClientLaunch = 1u << 6;
constexpr std::uint32_t kRequiredFlags =
    kFlagExplicitDacl | kFlagRemoteRejected | kFlagClientSidVerified |
    kFlagClientProcessVerified | kFlagRestrictedServiceSid |
    kFlagRestrictedClientToken | kFlagRestrictedClientLaunch;

class unique_handle {
 public:
  unique_handle() noexcept = default;
  explicit unique_handle(HANDLE value) noexcept : value_(value) {}
  unique_handle(const unique_handle&) = delete;
  unique_handle& operator=(const unique_handle&) = delete;
  unique_handle(unique_handle&& other) noexcept : value_(other.release()) {}
  unique_handle& operator=(unique_handle&& other) noexcept {
    if (this != &other) reset(other.release());
    return *this;
  }
  ~unique_handle() { reset(); }
  HANDLE get() const noexcept { return value_; }
  explicit operator bool() const noexcept {
    return value_ != nullptr && value_ != INVALID_HANDLE_VALUE;
  }
  HANDLE release() noexcept {
    HANDLE value = value_;
    value_ = nullptr;
    return value;
  }
  void reset(HANDLE value = nullptr) noexcept {
    if (*this) CloseHandle(value_);
    value_ = value;
  }

 private:
  HANDLE value_ = nullptr;
};

bool restricted_user_primary_token(HANDLE impersonation_token,
                                   unique_handle& result) {
  HANDLE primary_raw = nullptr;
  const DWORD primary_access =
      TOKEN_ASSIGN_PRIMARY | TOKEN_DUPLICATE | TOKEN_QUERY |
      TOKEN_ADJUST_DEFAULT | TOKEN_ADJUST_SESSIONID;
  if (!DuplicateTokenEx(impersonation_token, primary_access, nullptr,
                        SecurityImpersonation, TokenPrimary, &primary_raw)) {
    return false;
  }
  unique_handle primary(primary_raw);

  SID_IDENTIFIER_AUTHORITY nt_authority = SECURITY_NT_AUTHORITY;
  PSID interactive_sid = nullptr;
  if (!AllocateAndInitializeSid(&nt_authority, 1, SECURITY_INTERACTIVE_RID, 0,
                                0, 0, 0, 0, 0, 0, &interactive_sid)) {
    return false;
  }
  SID_AND_ATTRIBUTES disabled_interactive{};
  disabled_interactive.Sid = interactive_sid;
  HANDLE restricted_raw = nullptr;
  const BOOL created = CreateRestrictedToken(
      primary.get(), DISABLE_MAX_PRIVILEGE, 1, &disabled_interactive, 0,
      nullptr, 0, nullptr, &restricted_raw);
  FreeSid(interactive_sid);
  if (!created) return false;
  unique_handle restricted(restricted_raw);

  TOKEN_TYPE token_type = TokenImpersonation;
  DWORD returned = 0;
  if (!GetTokenInformation(restricted.get(), TokenType, &token_type,
                           sizeof(token_type), &returned) ||
      token_type != TokenPrimary) {
    return false;
  }

  LUID change_notify{};
  if (!LookupPrivilegeValueW(nullptr, SE_CHANGE_NOTIFY_NAME, &change_notify)) {
    return false;
  }
  DWORD privilege_bytes = 0;
  GetTokenInformation(restricted.get(), TokenPrivileges, nullptr, 0,
                      &privilege_bytes);
  if (privilege_bytes == 0 ||
      GetLastError() != ERROR_INSUFFICIENT_BUFFER) {
    return false;
  }
  std::vector<std::uint8_t> privilege_storage(privilege_bytes);
  if (!GetTokenInformation(restricted.get(), TokenPrivileges,
                           privilege_storage.data(), privilege_bytes,
                           &privilege_bytes)) {
    return false;
  }
  const auto* privileges =
      reinterpret_cast<const TOKEN_PRIVILEGES*>(privilege_storage.data());
  for (DWORD index = 0; index < privileges->PrivilegeCount; ++index) {
    const auto& privilege = privileges->Privileges[index];
    const bool enabled =
        (privilege.Attributes & SE_PRIVILEGE_ENABLED) != 0;
    const bool allowed =
        privilege.Luid.LowPart == change_notify.LowPart &&
        privilege.Luid.HighPart == change_notify.HighPart;
    if (enabled && !allowed) return false;
  }

  DWORD group_bytes = 0;
  GetTokenInformation(restricted.get(), TokenGroups, nullptr, 0, &group_bytes);
  if (group_bytes == 0 || GetLastError() != ERROR_INSUFFICIENT_BUFFER) {
    return false;
  }
  std::vector<std::uint8_t> group_storage(group_bytes);
  if (!GetTokenInformation(restricted.get(), TokenGroups,
                           group_storage.data(), group_bytes, &group_bytes)) {
    return false;
  }
  const auto* groups =
      reinterpret_cast<const TOKEN_GROUPS*>(group_storage.data());
  bool interactive_deny_only = false;
  SID_IDENTIFIER_AUTHORITY verify_authority = SECURITY_NT_AUTHORITY;
  PSID verify_interactive_sid = nullptr;
  if (!AllocateAndInitializeSid(
          &verify_authority, 1, SECURITY_INTERACTIVE_RID, 0, 0, 0, 0, 0, 0,
          0, &verify_interactive_sid)) {
    return false;
  }
  for (DWORD index = 0; index < groups->GroupCount; ++index) {
    if (EqualSid(groups->Groups[index].Sid, verify_interactive_sid)) {
      interactive_deny_only =
          (groups->Groups[index].Attributes & SE_GROUP_USE_FOR_DENY_ONLY) != 0;
      break;
    }
  }
  FreeSid(verify_interactive_sid);
  if (!interactive_deny_only) return false;

  result = std::move(restricted);
  return true;
}

class attribute_list {
 public:
  explicit attribute_list(DWORD count) {
    SIZE_T bytes = 0;
    InitializeProcThreadAttributeList(nullptr, count, 0, &bytes);
    if (bytes == 0) return;
    storage_ = std::make_unique<std::uint8_t[]>(bytes);
    value_ = reinterpret_cast<LPPROC_THREAD_ATTRIBUTE_LIST>(storage_.get());
    if (!InitializeProcThreadAttributeList(value_, count, 0, &bytes)) {
      value_ = nullptr;
      storage_.reset();
    }
  }
  attribute_list(const attribute_list&) = delete;
  attribute_list& operator=(const attribute_list&) = delete;
  ~attribute_list() {
    if (value_ != nullptr) DeleteProcThreadAttributeList(value_);
  }
  LPPROC_THREAD_ATTRIBUTE_LIST get() const noexcept { return value_; }
  explicit operator bool() const noexcept { return value_ != nullptr; }

 private:
  std::unique_ptr<std::uint8_t[]> storage_;
  LPPROC_THREAD_ATTRIBUTE_LIST value_ = nullptr;
};

class pseudo_console {
 public:
  pseudo_console() noexcept = default;
  pseudo_console(const pseudo_console&) = delete;
  pseudo_console& operator=(const pseudo_console&) = delete;
  ~pseudo_console() { reset(); }
  HPCON* address() noexcept { return &value_; }
  HPCON get() const noexcept { return value_; }
  explicit operator bool() const noexcept { return value_ != nullptr; }
  void reset() noexcept {
    if (value_ != nullptr) ClosePseudoConsole(value_);
    value_ = nullptr;
  }

 private:
  HPCON value_ = nullptr;
};

struct synthetic_controller {
  std::array<std::uint8_t, 32> controller_id{};
  std::array<std::uint8_t, 32> arm_nonce{};
  std::array<std::uint8_t, 32> empty_proof{};
  unique_handle job;
  unique_handle process;
  unique_handle thread;
  DWORD root_process_id = 0;
  std::uint64_t root_creation_time = 0;
  DWORD owner_client_process_id = 0;
  std::uint64_t owner_client_creation_time = 0;
  ULONGLONG last_heartbeat_tick = 0;
  controller_state state = controller_state::armed_suspended;
  std::uint32_t version = 1;
};

struct local_free_deleter {
  void operator()(void* value) const noexcept {
    if (value != nullptr) LocalFree(value);
  }
};

using local_ptr = std::unique_ptr<void, local_free_deleter>;

SERVICE_STATUS_HANDLE g_status_handle = nullptr;
SERVICE_STATUS g_status{};
unique_handle g_stop_event;
std::wstring g_expected_host_sid;
std::vector<synthetic_controller> g_synthetic_controllers;
std::mutex g_synthetic_controllers_mutex;

void fail(const wchar_t* message) {
  std::wcerr << message << L" (win32=" << GetLastError() << L")\n";
}

void report_runtime_failure(std::uint32_t stage, DWORD win32_error) {
  const std::wstring message =
      L"Ari Runtime Broker runtime failure stage=" +
      std::to_wstring(stage) + L" win32=" +
      std::to_wstring(win32_error);
  HANDLE source = RegisterEventSourceW(nullptr, kServiceName);
  if (source == nullptr) return;
  const wchar_t* strings[] = {message.c_str()};
  ReportEventW(source, EVENTLOG_ERROR_TYPE, 0, 1, nullptr, 1, 0, strings,
               nullptr);
  DeregisterEventSource(source);
}

bool sid_from_string(const std::wstring& value, local_ptr& storage,
                     PSID& sid) {
  PSID raw = nullptr;
  if (!ConvertStringSidToSidW(value.c_str(), &raw)) return false;
  storage.reset(raw);
  sid = raw;
  return IsValidSid(sid) != FALSE;
}

bool service_sid(local_ptr& storage, PSID& sid) {
  DWORD sid_size = 0;
  DWORD domain_size = 0;
  SID_NAME_USE use{};
  LookupAccountNameW(nullptr, L"NT SERVICE\\AriRuntimeBroker", nullptr,
                     &sid_size, nullptr, &domain_size, &use);
  if (GetLastError() != ERROR_INSUFFICIENT_BUFFER) return false;
  auto sid_bytes = std::make_unique<std::uint8_t[]>(sid_size);
  auto domain = std::make_unique<wchar_t[]>(domain_size + 1);
  if (!LookupAccountNameW(nullptr, L"NT SERVICE\\AriRuntimeBroker",
                          sid_bytes.get(), &sid_size, domain.get(),
                          &domain_size, &use)) {
    return false;
  }
  PSID copied = LocalAlloc(LMEM_FIXED, sid_size);
  if (copied == nullptr || !CopySid(sid_size, copied, sid_bytes.get())) {
    if (copied != nullptr) LocalFree(copied);
    return false;
  }
  storage.reset(copied);
  sid = copied;
  return true;
}

bool token_contains_sid(TOKEN_INFORMATION_CLASS info_class, PSID expected) {
  unique_handle token;
  HANDLE raw = nullptr;
  if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &raw)) return false;
  token.reset(raw);
  DWORD size = 0;
  GetTokenInformation(token.get(), info_class, nullptr, 0, &size);
  if (GetLastError() != ERROR_INSUFFICIENT_BUFFER || size == 0) return false;
  std::vector<std::uint8_t> bytes(size);
  if (!GetTokenInformation(token.get(), info_class, bytes.data(), size, &size)) {
    return false;
  }
  const auto* groups = reinterpret_cast<const TOKEN_GROUPS*>(bytes.data());
  for (DWORD index = 0; index < groups->GroupCount; ++index) {
    if (EqualSid(groups->Groups[index].Sid, expected)) return true;
  }
  return false;
}

bool restricted_service_sid_active() {
  local_ptr storage;
  PSID sid = nullptr;
  return service_sid(storage, sid) &&
         token_contains_sid(TokenGroups, sid) &&
         token_contains_sid(TokenRestrictedSids, sid);
}

bool enable_process_privilege(const wchar_t* privilege_name) {
  HANDLE raw_token = nullptr;
  if (!OpenProcessToken(GetCurrentProcess(),
                        TOKEN_ADJUST_PRIVILEGES | TOKEN_QUERY, &raw_token)) {
    return false;
  }
  unique_handle token(raw_token);
  TOKEN_PRIVILEGES privileges{};
  privileges.PrivilegeCount = 1;
  if (!LookupPrivilegeValueW(nullptr, privilege_name,
                             &privileges.Privileges[0].Luid)) {
    return false;
  }
  privileges.Privileges[0].Attributes = SE_PRIVILEGE_ENABLED;
  SetLastError(ERROR_SUCCESS);
  if (!AdjustTokenPrivileges(token.get(), FALSE, &privileges,
                             sizeof(privileges), nullptr, nullptr)) {
    return false;
  }
  return GetLastError() == ERROR_SUCCESS;
}

bool explicit_pipe_security(const std::wstring& host_sid,
                            SECURITY_ATTRIBUTES& attributes,
                            local_ptr& descriptor) {
  local_ptr service_storage;
  PSID service = nullptr;
  if (!service_sid(service_storage, service)) return false;
  LPWSTR service_text = nullptr;
  if (!ConvertSidToStringSidW(service, &service_text)) return false;
  local_ptr service_text_storage(service_text);
  const std::wstring sddl =
      L"D:P(A;;GA;;;SY)(A;;GA;;;LS)(A;;GA;;;" +
      std::wstring(service_text) + L")(A;;GRGW;;;" + host_sid + L")";
  PSECURITY_DESCRIPTOR raw = nullptr;
  if (!ConvertStringSecurityDescriptorToSecurityDescriptorW(
          sddl.c_str(), SDDL_REVISION_1, &raw, nullptr)) {
    return false;
  }
  descriptor.reset(raw);
  BOOL present = FALSE;
  BOOL defaulted = TRUE;
  PACL dacl = nullptr;
  if (!GetSecurityDescriptorDacl(raw, &present, &dacl, &defaulted) ||
      !present || dacl == nullptr || defaulted) {
    return false;
  }
  attributes.nLength = sizeof(attributes);
  attributes.lpSecurityDescriptor = raw;
  attributes.bInheritHandle = FALSE;
  return true;
}

unique_handle create_pipe(const std::wstring& host_sid) {
  SECURITY_ATTRIBUTES attributes{};
  local_ptr descriptor;
  if (!explicit_pipe_security(host_sid, attributes, descriptor)) return {};
  return unique_handle(CreateNamedPipeW(
      kPipeName, PIPE_ACCESS_DUPLEX | FILE_FLAG_OVERLAPPED,
      PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT |
          PIPE_REJECT_REMOTE_CLIENTS,
      PIPE_UNLIMITED_INSTANCES, 64 * 1024, 64 * 1024, 0,
      &attributes));
}

bool same_sid(PSID actual, const std::wstring& expected_text) {
  local_ptr storage;
  PSID expected = nullptr;
  return sid_from_string(expected_text, storage, expected) &&
         EqualSid(actual, expected) != FALSE;
}

std::uint64_t filetime_value(const FILETIME& value) {
  ULARGE_INTEGER combined{};
  combined.LowPart = value.dwLowDateTime;
  combined.HighPart = value.dwHighDateTime;
  return combined.QuadPart;
}

bool process_creation_time(HANDLE process, std::uint64_t& result) {
  FILETIME created{}, exited{}, kernel{}, user_time{};
  if (!GetProcessTimes(process, &created, &exited, &kernel, &user_time)) {
    return false;
  }
  result = filetime_value(created);
  return result != 0;
}

bool secure_random(void* output, std::size_t bytes) {
  return bytes <= (std::numeric_limits<ULONG>::max)() &&
         SystemFunction036(output, static_cast<ULONG>(bytes)) != FALSE;
}

bool equal_capability(const std::uint8_t* left, const std::uint8_t* right,
                      std::size_t bytes) {
  std::uint8_t difference = 0;
  for (std::size_t index = 0; index < bytes; ++index) {
    difference |= left[index] ^ right[index];
  }
  return difference == 0;
}

bool request_reserved_zero(const ControllerCommandRequest& request) {
  std::uint32_t combined = 0;
  for (const auto value : request.reserved) combined |= value;
  return combined == 0;
}

bool module_path(std::wstring& result) {
  std::vector<wchar_t> buffer(32768);
  const DWORD length =
      GetModuleFileNameW(nullptr, buffer.data(), static_cast<DWORD>(buffer.size()));
  if (length == 0 || length >= buffer.size()) return false;
  result.assign(buffer.data(), length);
  return true;
}

bool create_kill_on_close_job(unique_handle& result) {
  unique_handle job(CreateJobObjectW(nullptr, nullptr));
  if (!job) return false;
  JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits{};
  limits.BasicLimitInformation.LimitFlags =
      JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
  if (!SetInformationJobObject(job.get(), JobObjectExtendedLimitInformation,
                               &limits, sizeof(limits))) {
    return false;
  }
  JOBOBJECT_EXTENDED_LIMIT_INFORMATION verified{};
  if (!QueryInformationJobObject(job.get(), JobObjectExtendedLimitInformation,
                                 &verified, sizeof(verified), nullptr) ||
      (verified.BasicLimitInformation.LimitFlags &
       JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE) == 0 ||
      (verified.BasicLimitInformation.LimitFlags &
       (JOB_OBJECT_LIMIT_BREAKAWAY_OK |
        JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK)) != 0) {
    return false;
  }
  result = std::move(job);
  return true;
}

bool job_active_process_count(HANDLE job, std::uint32_t& count) {
  constexpr std::size_t kMaximumProcesses = 64;
  const std::size_t bytes =
      sizeof(JOBOBJECT_BASIC_PROCESS_ID_LIST) +
      (kMaximumProcesses - 1) * sizeof(ULONG_PTR);
  std::vector<std::uint8_t> storage(bytes);
  auto* list =
      reinterpret_cast<JOBOBJECT_BASIC_PROCESS_ID_LIST*>(storage.data());
  if (!QueryInformationJobObject(job, JobObjectBasicProcessIdList, list,
                                 static_cast<DWORD>(storage.size()), nullptr) ||
      list->NumberOfAssignedProcesses > kMaximumProcesses ||
      list->NumberOfProcessIdsInList > kMaximumProcesses ||
      list->NumberOfAssignedProcesses != list->NumberOfProcessIdsInList) {
    return false;
  }
  count = list->NumberOfAssignedProcesses;
  return true;
}

bool wait_for_job_empty(HANDLE job) {
  const ULONGLONG deadline = GetTickCount64() + kIoTimeoutMs;
  while (GetTickCount64() < deadline) {
    std::uint32_t active = 0;
    if (!job_active_process_count(job, active)) return false;
    if (active == 0) return true;
    Sleep(10);
  }
  return false;
}

synthetic_controller* find_controller(const std::uint8_t* controller_id) {
  for (auto& controller : g_synthetic_controllers) {
    if (equal_capability(controller.controller_id.data(), controller_id,
                         controller.controller_id.size())) {
      return &controller;
    }
  }
  return nullptr;
}

bool prepare_synthetic_controller(synthetic_controller& result) {
  if (!secure_random(result.controller_id.data(),
                     result.controller_id.size()) ||
      !secure_random(result.arm_nonce.data(), result.arm_nonce.size()) ||
      !create_kill_on_close_job(result.job)) {
    return false;
  }
  attribute_list attributes(1);
  if (!attributes) return false;
  HANDLE jobs[] = {result.job.get()};
  if (!UpdateProcThreadAttribute(attributes.get(), 0,
                                 PROC_THREAD_ATTRIBUTE_JOB_LIST, jobs,
                                 sizeof(jobs), nullptr, nullptr)) {
    return false;
  }
  std::wstring executable;
  if (!module_path(executable)) return false;
  std::wstring command = L"\"" + executable + L"\" --synthetic-child";
  std::vector<wchar_t> mutable_command(command.begin(), command.end());
  mutable_command.push_back(L'\0');
  STARTUPINFOEXW startup{};
  startup.StartupInfo.cb = sizeof(startup);
  startup.lpAttributeList = attributes.get();
  PROCESS_INFORMATION process{};
  const DWORD flags =
      CREATE_SUSPENDED | CREATE_NO_WINDOW | EXTENDED_STARTUPINFO_PRESENT;
  if (!CreateProcessW(executable.c_str(), mutable_command.data(), nullptr,
                      nullptr, FALSE, flags, nullptr, nullptr,
                      &startup.StartupInfo, &process)) {
    return false;
  }
  result.process.reset(process.hProcess);
  result.thread.reset(process.hThread);
  result.root_process_id = process.dwProcessId;
  if (!process_creation_time(result.process.get(),
                             result.root_creation_time)) {
    TerminateJobObject(result.job.get(), kSyntheticExitCode);
    return false;
  }
  BOOL assigned = FALSE;
  std::uint32_t active = 0;
  if (!IsProcessInJob(result.process.get(), result.job.get(), &assigned) ||
      !assigned ||
      !job_active_process_count(result.job.get(), active) || active != 1) {
    TerminateJobObject(result.job.get(), kSyntheticExitCode);
    return false;
  }
  result.state = controller_state::armed_suspended;
  result.version = 1;
  return true;
}

bool verify_restricted_user_launch(
    HANDLE restricted_user_token,
    std::uint32_t& failure_stage) {
  failure_stage = 1;
  unique_handle job;
  if (!create_kill_on_close_job(job)) return false;
  failure_stage = 2;
  SECURITY_ATTRIBUTES inheritable{sizeof(SECURITY_ATTRIBUTES), nullptr, TRUE};
  HANDLE read_raw = nullptr;
  HANDLE write_raw = nullptr;
  if (!CreatePipe(&read_raw, &write_raw, &inheritable, 0)) return false;
  unique_handle read_pipe(read_raw);
  unique_handle write_pipe(write_raw);
  unique_handle null_input(CreateFileW(
      L"NUL", GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE, &inheritable,
      OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr));
  if (!null_input) return false;
  failure_stage = 3;
  if (!SetHandleInformation(read_pipe.get(), HANDLE_FLAG_INHERIT, 0)) {
    return false;
  }

  failure_stage = 4;
  attribute_list attributes(2);
  if (!attributes) return false;
  HANDLE jobs[] = {job.get()};
  std::array<HANDLE, 2> inherited{
      null_input.get(), write_pipe.get()};
  failure_stage = 5;
  if (!UpdateProcThreadAttribute(attributes.get(), 0,
                                 PROC_THREAD_ATTRIBUTE_JOB_LIST, jobs,
                                 sizeof(jobs), nullptr, nullptr) ||
      !UpdateProcThreadAttribute(
          attributes.get(), 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
          inherited.data(), sizeof(HANDLE) * inherited.size(), nullptr,
          nullptr)) {
    return false;
  }
  failure_stage = 6;
  std::wstring executable;
  if (!module_path(executable)) return false;
  std::wstring command =
      L"\"" + executable + L"\" --restricted-user-child";
  std::vector<wchar_t> mutable_command(command.begin(), command.end());
  mutable_command.push_back(L'\0');
  STARTUPINFOEXW startup{};
  startup.StartupInfo.cb = sizeof(startup);
  startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
  startup.StartupInfo.hStdInput = null_input.get();
  startup.StartupInfo.hStdOutput = write_pipe.get();
  startup.StartupInfo.hStdError = write_pipe.get();
  startup.lpAttributeList = attributes.get();
  PROCESS_INFORMATION process{};
  const DWORD flags = CREATE_NO_WINDOW | EXTENDED_STARTUPINFO_PRESENT;
  failure_stage = 7;
  const BOOL created = CreateProcessAsUserW(
      restricted_user_token, executable.c_str(), mutable_command.data(),
      nullptr, nullptr, TRUE, flags, nullptr, nullptr,
      &startup.StartupInfo, &process);
  if (!created) {
    const DWORD error = GetLastError();
    failure_stage =
        error == ERROR_PRIVILEGE_NOT_HELD
            ? 41
            : error == ERROR_ACCESS_DENIED ? 42 : 43;
    return false;
  }
  unique_handle child_process(process.hProcess);
  unique_handle child_thread(process.hThread);
  write_pipe.reset();
  null_input.reset();
  failure_stage = 8;
  std::array<char, 6> ready{};
  DWORD read = 0;
  const bool output_ready =
      ReadFile(read_pipe.get(), ready.data(), static_cast<DWORD>(ready.size()),
               &read, nullptr) &&
      read == ready.size() &&
      std::memcmp(ready.data(), "READY\n", ready.size()) == 0;
  const DWORD wait = WaitForSingleObject(child_process.get(), kIoTimeoutMs);
  DWORD exit_code = 1;
  if (!output_ready) failure_stage = 10;
  if (wait != WAIT_OBJECT_0) failure_stage = 11;
  if (wait == WAIT_OBJECT_0 &&
      !GetExitCodeProcess(child_process.get(), &exit_code)) {
    failure_stage = 12;
  } else if (wait == WAIT_OBJECT_0 && exit_code != 0) {
    failure_stage =
        20 + (std::min)(exit_code, static_cast<DWORD>(50));
  }
  const bool empty = wait_for_job_empty(job.get());
  if (!empty && failure_stage == 8) {
    failure_stage = 13;
  }
  if (!output_ready || wait != WAIT_OBJECT_0 || exit_code != 0 || !empty) {
    TerminateJobObject(job.get(), kSyntheticExitCode);
    wait_for_job_empty(job.get());
    return false;
  }
  failure_stage = 0;
  return true;
}

ControllerReceipt controller_receipt(
    controller_operation operation, controller_status status,
    std::uint32_t flags, DWORD client_process_id,
    std::uint64_t broker_creation_time,
    std::uint64_t client_creation_time,
    const synthetic_controller* controller,
    std::uint32_t failure_stage = 0) {
  ControllerReceipt receipt{};
  std::memcpy(receipt.magic, "ARICTRL1", sizeof(receipt.magic));
  receipt.version = 1;
  receipt.operation = static_cast<std::uint32_t>(operation);
  receipt.status = static_cast<std::uint32_t>(status);
  receipt.flags = flags;
  receipt.broker_process_id = GetCurrentProcessId();
  receipt.client_process_id = client_process_id;
  receipt.broker_creation_time = broker_creation_time;
  receipt.client_creation_time = client_creation_time;
  receipt.failure_stage = failure_stage;
  if (controller != nullptr) {
    receipt.root_process_id = controller->root_process_id;
    receipt.state = static_cast<std::uint32_t>(controller->state);
    receipt.controller_version = controller->version;
    receipt.root_creation_time = controller->root_creation_time;
    std::memcpy(receipt.controller_id, controller->controller_id.data(),
                controller->controller_id.size());
    if (controller->state == controller_state::armed_suspended) {
      std::memcpy(receipt.arm_nonce, controller->arm_nonce.data(),
                  controller->arm_nonce.size());
    }
    if (controller->state == controller_state::empty) {
      std::memcpy(receipt.empty_proof, controller->empty_proof.data(),
                  controller->empty_proof.size());
    }
    std::uint32_t active = 0;
    if (job_active_process_count(controller->job.get(), active)) {
      receipt.active_process_count = active;
    } else {
      receipt.status =
          static_cast<std::uint32_t>(controller_status::process_failure);
    }
  }
  return receipt;
}

bool authenticate_client(HANDLE pipe, const std::wstring& expected_sid,
                         DWORD& client_process_id,
                         std::uint64_t& client_creation_time,
                         std::uint32_t& verified_flags,
                         std::uint32_t& failure_stage,
                         unique_handle* restricted_client_token = nullptr) {
  failure_stage = 1;
  if (!GetNamedPipeClientProcessId(pipe, &client_process_id) ||
      client_process_id == 0) {
    return false;
  }
  failure_stage = 2;
  if (!ImpersonateNamedPipeClient(pipe)) return false;
  bool accepted = false;
  HANDLE raw_token = nullptr;
  failure_stage = 3;
  unique_handle candidate_token;
  if (OpenThreadToken(GetCurrentThread(), TOKEN_QUERY | TOKEN_DUPLICATE, FALSE,
                      &raw_token)) {
    unique_handle token(raw_token);
    DWORD size = 0;
    GetTokenInformation(token.get(), TokenUser, nullptr, 0, &size);
    if (GetLastError() == ERROR_INSUFFICIENT_BUFFER && size > 0) {
      std::vector<std::uint8_t> bytes(size);
      if (GetTokenInformation(token.get(), TokenUser, bytes.data(), size,
                              &size)) {
        const auto* token_user =
            reinterpret_cast<const TOKEN_USER*>(bytes.data());
        accepted = same_sid(token_user->User.Sid, expected_sid);
        if (accepted && restricted_client_token != nullptr) {
          accepted =
              restricted_user_primary_token(token.get(), candidate_token);
          if (!accepted) failure_stage = 6;
        }
        if (accepted) verified_flags |= kFlagClientSidVerified;
      }
    }
  }
  failure_stage = 4;
  if (accepted) {
    unique_handle process(OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE,
                                      client_process_id));
    DWORD confirmed_process_id = 0;
    failure_stage = 5;
    accepted = process &&
               process_creation_time(process.get(), client_creation_time) &&
               GetNamedPipeClientProcessId(pipe, &confirmed_process_id) &&
               confirmed_process_id == client_process_id;
    if (accepted) verified_flags |= kFlagClientProcessVerified;
  }
  RevertToSelf();
  if (accepted && restricted_client_token != nullptr) {
    *restricted_client_token = std::move(candidate_token);
  } else {
    candidate_token.reset();
  }
  failure_stage = accepted ? 0 : failure_stage;
  return accepted;
}

bool wait_overlapped(HANDLE io, OVERLAPPED& overlapped, DWORD timeout,
                     DWORD& transferred) {
  const HANDLE handles[] = {overlapped.hEvent, g_stop_event.get()};
  const DWORD count = g_stop_event ? 2 : 1;
  const DWORD wait = WaitForMultipleObjects(count, handles, FALSE, timeout);
  if (wait != WAIT_OBJECT_0) {
    CancelIoEx(io, &overlapped);
    WaitForSingleObject(overlapped.hEvent, INFINITE);
    return false;
  }
  return GetOverlappedResult(io, &overlapped, &transferred, FALSE) != FALSE;
}

bool read_exact(HANDLE pipe, void* output, DWORD bytes) {
  auto* cursor = static_cast<std::uint8_t*>(output);
  DWORD remaining = bytes;
  while (remaining != 0) {
    unique_handle event(CreateEventW(nullptr, TRUE, FALSE, nullptr));
    if (!event) return false;
    OVERLAPPED overlapped{};
    overlapped.hEvent = event.get();
    DWORD transferred = 0;
    if (ReadFile(pipe, cursor, remaining, nullptr, &overlapped)) {
      if (!GetOverlappedResult(pipe, &overlapped, &transferred, FALSE)) {
        return false;
      }
    } else if (GetLastError() != ERROR_IO_PENDING ||
               !wait_overlapped(pipe, overlapped, kIoTimeoutMs,
                                transferred)) {
      return false;
    }
    if (transferred == 0 || transferred > remaining) return false;
    cursor += transferred;
    remaining -= transferred;
  }
  return true;
}

bool write_exact(HANDLE pipe, const void* input, DWORD bytes) {
  const auto* cursor = static_cast<const std::uint8_t*>(input);
  DWORD remaining = bytes;
  while (remaining != 0) {
    unique_handle event(CreateEventW(nullptr, TRUE, FALSE, nullptr));
    if (!event) return false;
    OVERLAPPED overlapped{};
    overlapped.hEvent = event.get();
    DWORD transferred = 0;
    if (WriteFile(pipe, cursor, remaining, nullptr, &overlapped)) {
      if (!GetOverlappedResult(pipe, &overlapped, &transferred, FALSE)) {
        return false;
      }
    } else if (GetLastError() != ERROR_IO_PENDING ||
               !wait_overlapped(pipe, overlapped, kIoTimeoutMs,
                                transferred)) {
      return false;
    }
    if (transferred == 0 || transferred > remaining) return false;
    cursor += transferred;
    remaining -= transferred;
  }
  return true;
}

std::uint32_t read_big_endian_u32(const std::uint8_t* value) {
  return (static_cast<std::uint32_t>(value[0]) << 24) |
         (static_cast<std::uint32_t>(value[1]) << 16) |
         (static_cast<std::uint32_t>(value[2]) << 8) |
         static_cast<std::uint32_t>(value[3]);
}

void write_big_endian_u32(std::uint8_t* output, std::uint32_t value) {
  output[0] = static_cast<std::uint8_t>(value >> 24);
  output[1] = static_cast<std::uint8_t>(value >> 16);
  output[2] = static_cast<std::uint8_t>(value >> 8);
  output[3] = static_cast<std::uint8_t>(value);
}

bool sha256_bytes(const void* input, std::size_t bytes,
                  std::array<std::uint8_t, 32>& output) {
  if (bytes > (std::numeric_limits<ULONG>::max)()) return false;
  BCRYPT_ALG_HANDLE algorithm = nullptr;
  if (BCryptOpenAlgorithmProvider(&algorithm, BCRYPT_SHA256_ALGORITHM, nullptr,
                                  0) < 0) {
    return false;
  }
  const NTSTATUS status = BCryptHash(
      algorithm, nullptr, 0,
      const_cast<PUCHAR>(static_cast<const UCHAR*>(input)),
      static_cast<ULONG>(bytes), output.data(),
      static_cast<ULONG>(output.size()));
  BCryptCloseAlgorithmProvider(algorithm, 0);
  return status >= 0;
}

bool bytes_zero(const std::uint8_t* bytes, std::size_t count) {
  std::uint8_t combined = 0;
  for (std::size_t index = 0; index < count; ++index) {
    combined |= bytes[index];
  }
  return combined == 0;
}

bool extract_ascii_identifier(const char* input, std::size_t capacity,
                              bool model, std::string& output) {
  std::size_t length = 0;
  while (length < capacity && input[length] != '\0') ++length;
  if (length == 0 || length >= capacity) return false;
  for (std::size_t index = length + 1; index < capacity; ++index) {
    if (input[index] != '\0') return false;
  }
  for (std::size_t index = 0; index < length; ++index) {
    const unsigned char value = static_cast<unsigned char>(input[index]);
    const bool alpha_numeric =
        (value >= 'A' && value <= 'Z') ||
        (value >= 'a' && value <= 'z') ||
        (value >= '0' && value <= '9');
    const bool punctuation =
        value == '.' || value == '_' || value == ':' || value == '-' ||
        (model && value == '/');
    if (!alpha_numeric && !punctuation) return false;
  }
  const unsigned char first = static_cast<unsigned char>(input[0]);
  if (!((first >= 'A' && first <= 'Z') ||
        (first >= 'a' && first <= 'z') ||
        (first >= '0' && first <= '9'))) {
    return false;
  }
  output.assign(input, length);
  return true;
}

bool runtime_request_valid(const RuntimeLaunchRequest& request,
                           std::string& bundle_id, std::string& model) {
  const bool magic =
      std::memcmp(request.magic, "ARIRUN2\0", sizeof(request.magic)) == 0;
  std::string session_id;
  return magic && request.version == 2 && request.generation > 0 &&
         (request.flags & ~1u) == 0 && request.reasoning <= 7 &&
         request.prompt_byte_count > 0 &&
         request.prompt_byte_count <= kMaximumRuntimePromptBytes &&
         request.workspace_byte_count > 0 &&
         request.workspace_byte_count <= kMaximumWorkspacePathBytes &&
         request.reserved == 0 &&
         bytes_zero(request.reserved_tail, sizeof(request.reserved_tail)) &&
         !bytes_zero(request.bundle_manifest_hash, 32) &&
         !bytes_zero(request.workspace_hash, 32) &&
         !bytes_zero(request.prompt_hash, 32) &&
         !bytes_zero(request.launch_nonce_hash, 32) &&
         !bytes_zero(request.launch_binding_hash, 32) &&
         extract_ascii_identifier(request.session_id,
                                  sizeof(request.session_id), false,
                                  session_id) &&
         extract_ascii_identifier(request.bundle_id, sizeof(request.bundle_id),
                                  false, bundle_id) &&
         extract_ascii_identifier(request.model, sizeof(request.model), true,
                                  model);
}

struct mcp_credential {
  std::string slot_id;
  std::vector<std::uint8_t> value;
};

bool mcp_request_valid(const McpLaunchRequest& request,
                       std::string& bundle_id) {
  std::string invocation_id;
  std::string command_ref;
  std::string command_catalog_id;
  std::string tool_id;
  const bool has_workspace = request.workspace_access == 1;
  return std::memcmp(request.magic, "ARIMCP1\0", sizeof(request.magic)) == 0 &&
         request.version == 1 && request.purpose <= 1 &&
         request.attempt_generation > 0 && request.workspace_access <= 1 &&
         request.workspace_byte_count <= kMaximumWorkspacePathBytes &&
         request.credential_count <= 20 &&
         request.command_catalog_revision > 0 &&
         request.capability_registry_revision > 0 &&
         request.configuration_revision > 0 && request.runtime_revision > 0 &&
         request.input_byte_count > 0 &&
         request.input_byte_count <= 16 * kMaximumMcpFrameBytes &&
         bytes_zero(request.reserved_tail, sizeof(request.reserved_tail)) &&
         !bytes_zero(request.bundle_manifest_hash, 32) &&
         !bytes_zero(request.policy_hash, 32) &&
         !bytes_zero(request.input_hash, 32) &&
         !bytes_zero(request.credential_slot_set_hash, 32) &&
         !bytes_zero(request.launch_nonce_hash, 32) &&
         !bytes_zero(request.launch_binding_hash, 32) &&
         (has_workspace
              ? request.workspace_byte_count > 0 &&
                    !bytes_zero(request.workspace_hash, 32)
              : request.workspace_byte_count == 0 &&
                    bytes_zero(request.workspace_hash, 32)) &&
         extract_ascii_identifier(request.invocation_id,
                                  sizeof(request.invocation_id), false,
                                  invocation_id) &&
         extract_ascii_identifier(request.command_ref,
                                  sizeof(request.command_ref), false,
                                  command_ref) &&
         command_ref.rfind("server-command:mcp:", 0) == 0 &&
         extract_ascii_identifier(request.command_catalog_id,
                                  sizeof(request.command_catalog_id), false,
                                  command_catalog_id) &&
         extract_ascii_identifier(request.bundle_id, sizeof(request.bundle_id),
                                  false, bundle_id) &&
         extract_ascii_identifier(request.tool_id, sizeof(request.tool_id),
                                  false, tool_id);
}

bool read_mcp_frame(HANDLE pipe, const McpLaunchRequest& request,
                    std::uint8_t expected_kind,
                    std::uint32_t expected_sequence,
                    std::size_t maximum_payload,
                    std::vector<std::uint8_t>& payload) {
  std::array<std::uint8_t, kMcpDataHeaderBytes> header{};
  if (!read_exact(pipe, header.data(), static_cast<DWORD>(header.size()))) {
    SecureZeroMemory(header.data(), header.size());
    return false;
  }
  const std::uint32_t sequence = read_big_endian_u32(header.data() + 8);
  const std::uint32_t payload_bytes =
      read_big_endian_u32(header.data() + 12);
  const bool valid =
      std::memcmp(header.data(), "AMCP", 4) == 0 && header[4] == 1 &&
      header[5] == expected_kind && header[6] == 0 && header[7] == 0 &&
      sequence == expected_sequence && payload_bytes <= maximum_payload &&
      equal_capability(header.data() + 16, request.launch_binding_hash, 32);
  SecureZeroMemory(header.data(), header.size());
  if (!valid) return false;
  payload.resize(payload_bytes);
  if (payload_bytes != 0 &&
      !read_exact(pipe, payload.data(), payload_bytes)) {
    SecureZeroMemory(payload.data(), payload.size());
    payload.clear();
    return false;
  }
  return true;
}

bool decode_mcp_credential(std::vector<std::uint8_t>& payload,
                           mcp_credential& credential) {
  if (payload.size() < 10) return false;
  const std::uint16_t slot_bytes =
      static_cast<std::uint16_t>((payload[0] << 8) | payload[1]);
  const std::uint32_t value_bytes = read_big_endian_u32(payload.data() + 4);
  if (payload[2] != 0 || payload[3] != 0 || slot_bytes < 2 ||
      slot_bytes > 200 || value_bytes < 1 ||
      value_bytes > kMaximumMcpCredentialBytes ||
      payload.size() != 8ull + slot_bytes + value_bytes) {
    return false;
  }
  std::string slot(reinterpret_cast<const char*>(payload.data() + 8),
                   slot_bytes);
  const bool slot_valid = std::all_of(
      slot.begin(), slot.end(), [](unsigned char value) {
        return (value >= 'A' && value <= 'Z') ||
               (value >= 'a' && value <= 'z') ||
               (value >= '0' && value <= '9') || value == '.' ||
               value == '_' || value == ':' || value == '-';
      }) &&
      ((slot[0] >= 'A' && slot[0] <= 'Z') ||
       (slot[0] >= 'a' && slot[0] <= 'z') ||
       (slot[0] >= '0' && slot[0] <= '9'));
  if (!slot_valid) {
    SecureZeroMemory(slot.data(), slot.size());
    return false;
  }
  credential.slot_id = std::move(slot);
  credential.value.assign(payload.begin() + 8 + slot_bytes, payload.end());
  return true;
}

bool read_mcp_launch_material(HANDLE pipe, const McpLaunchRequest& request,
                              std::vector<std::uint8_t>& workspace,
                              std::vector<mcp_credential>& credentials) {
  std::vector<std::uint8_t> nonce;
  if (!read_mcp_frame(pipe, request, 14, 0, 32, nonce) ||
      nonce.size() != 32) {
    SecureZeroMemory(nonce.data(), nonce.size());
    return false;
  }
  std::array<std::uint8_t, 32> nonce_hash{};
  const bool nonce_valid =
      sha256_bytes(nonce.data(), nonce.size(), nonce_hash) &&
      equal_capability(nonce_hash.data(), request.launch_nonce_hash, 32);
  SecureZeroMemory(nonce.data(), nonce.size());
  SecureZeroMemory(nonce_hash.data(), nonce_hash.size());
  if (!nonce_valid) return false;
  if (request.workspace_access == 1) {
    if (!read_mcp_frame(pipe, request, 1, 0, kMaximumWorkspacePathBytes,
                        workspace) ||
        workspace.size() != request.workspace_byte_count) {
      return false;
    }
    std::array<std::uint8_t, 32> workspace_hash{};
    const bool workspace_valid =
        sha256_bytes(workspace.data(), workspace.size(), workspace_hash) &&
        equal_capability(workspace_hash.data(), request.workspace_hash, 32);
    SecureZeroMemory(workspace_hash.data(), workspace_hash.size());
    if (!workspace_valid) return false;
  }
  credentials.reserve(request.credential_count);
  std::string previous_slot;
  for (std::uint32_t index = 0; index < request.credential_count; ++index) {
    std::vector<std::uint8_t> payload;
    if (!read_mcp_frame(pipe, request, 2, index,
                        kMaximumMcpCredentialBytes + 208, payload)) {
      return false;
    }
    mcp_credential credential;
    const bool valid = decode_mcp_credential(payload, credential) &&
                       (previous_slot.empty() ||
                        previous_slot < credential.slot_id);
    SecureZeroMemory(payload.data(), payload.size());
    if (!valid) {
      SecureZeroMemory(credential.value.data(), credential.value.size());
      SecureZeroMemory(credential.slot_id.data(), credential.slot_id.size());
      return false;
    }
    previous_slot = credential.slot_id;
    credentials.push_back(std::move(credential));
  }
  SecureZeroMemory(previous_slot.data(), previous_slot.size());
  return true;
}

bool read_runtime_input(HANDLE pipe, const RuntimeLaunchRequest& request,
                        std::vector<std::uint8_t>& workspace,
                        std::vector<std::uint8_t>& prompt) {
  std::uint32_t stdin_sequence = 0;
  bool workspace_seen = false;
  bool stdin_closed = false;
  while (!stdin_closed) {
    std::array<std::uint8_t, kRuntimeDataHeaderBytes> header{};
    if (!read_exact(pipe, header.data(),
                    static_cast<DWORD>(header.size()))) {
      SecureZeroMemory(header.data(), header.size());
      return false;
    }
    const std::uint8_t kind = header[5];
    const std::uint32_t sequence = read_big_endian_u32(header.data() + 8);
    const std::uint32_t payload_bytes =
        read_big_endian_u32(header.data() + 12);
    const bool header_valid =
        std::memcmp(header.data(), "ARI2", 4) == 0 && header[4] == 2 &&
        header[6] == 0 && header[7] == 0 &&
        payload_bytes <= kMaximumRuntimeFrameBytes &&
        equal_capability(header.data() + 16, request.launch_binding_hash, 32);
    if (!header_valid) {
      SecureZeroMemory(header.data(), header.size());
      return false;
    }
    std::vector<std::uint8_t> payload(payload_bytes);
    if (payload_bytes != 0 &&
        !read_exact(pipe, payload.data(), payload_bytes)) {
      SecureZeroMemory(header.data(), header.size());
      SecureZeroMemory(payload.data(), payload.size());
      return false;
    }
    bool accepted = false;
    if (kind == 1 && !workspace_seen && sequence == 0 &&
        payload_bytes == request.workspace_byte_count) {
      workspace = payload;
      workspace_seen = true;
      accepted = true;
    } else if (kind == 2 && workspace_seen &&
               sequence == stdin_sequence &&
               prompt.size() + payload.size() <=
                   request.prompt_byte_count) {
      prompt.insert(prompt.end(), payload.begin(), payload.end());
      ++stdin_sequence;
      accepted = true;
    } else if (kind == 3 && workspace_seen &&
               sequence == stdin_sequence && payload_bytes == 0 &&
               prompt.size() == request.prompt_byte_count) {
      ++stdin_sequence;
      stdin_closed = true;
      accepted = true;
    }
    SecureZeroMemory(header.data(), header.size());
    SecureZeroMemory(payload.data(), payload.size());
    if (!accepted) return false;
  }
  std::array<std::uint8_t, 32> workspace_hash{};
  std::array<std::uint8_t, 32> prompt_hash{};
  const bool valid =
      workspace_seen &&
      sha256_bytes(workspace.data(), workspace.size(), workspace_hash) &&
      sha256_bytes(prompt.data(), prompt.size(), prompt_hash) &&
      equal_capability(workspace_hash.data(), request.workspace_hash, 32) &&
      equal_capability(prompt_hash.data(), request.prompt_hash, 32);
  SecureZeroMemory(workspace_hash.data(), workspace_hash.size());
  SecureZeroMemory(prompt_hash.data(), prompt_hash.size());
  return valid;
}

bool terminal_request_valid(const TerminalLaunchRequest& request,
                            std::string& shell_profile_id) {
  const bool magic =
      std::memcmp(request.magic, "ARITRM1\0", sizeof(request.magic)) == 0;
  std::string terminal_session_id;
  std::string project_id;
  std::string workspace_binding_id;
  return magic && request.version == 1 && request.generation > 0 &&
         request.workspace_binding_revision > 0 &&
         request.columns >= 20 && request.columns <= 500 &&
         request.rows >= 5 && request.rows <= 200 &&
         request.workspace_byte_count > 0 &&
         request.workspace_byte_count <= kMaximumWorkspacePathBytes &&
         request.relative_cwd_byte_count > 0 &&
         request.relative_cwd_byte_count <= 4096 &&
         request.reserved == 0 &&
         bytes_zero(request.reserved_tail, sizeof(request.reserved_tail)) &&
         !bytes_zero(request.workspace_hash, 32) &&
         !bytes_zero(request.relative_cwd_hash, 32) &&
         !bytes_zero(request.launch_nonce_hash, 32) &&
         !bytes_zero(request.launch_binding_hash, 32) &&
         extract_ascii_identifier(
             request.terminal_session_id,
             sizeof(request.terminal_session_id), false,
             terminal_session_id) &&
         extract_ascii_identifier(request.project_id,
                                  sizeof(request.project_id), false,
                                  project_id) &&
         extract_ascii_identifier(
             request.workspace_binding_id,
             sizeof(request.workspace_binding_id), false,
             workspace_binding_id) &&
         extract_ascii_identifier(
             request.shell_profile_id,
             sizeof(request.shell_profile_id), false,
             shell_profile_id) &&
         shell_profile_id == "powershell-default";
}

bool read_terminal_launch_input(
    HANDLE pipe, const TerminalLaunchRequest& request,
    std::vector<std::uint8_t>& workspace,
    std::vector<std::uint8_t>& relative_cwd) {
  bool workspace_seen = false;
  bool relative_seen = false;
  for (int frame_index = 0; frame_index < 2; ++frame_index) {
    std::array<std::uint8_t, kTerminalDataHeaderBytes> header{};
    if (!read_exact(pipe, header.data(),
                    static_cast<DWORD>(header.size()))) {
      SecureZeroMemory(header.data(), header.size());
      return false;
    }
    const std::uint8_t kind = header[5];
    const std::uint32_t sequence =
        read_big_endian_u32(header.data() + 8);
    const std::uint32_t payload_bytes =
        read_big_endian_u32(header.data() + 12);
    const bool header_valid =
        std::memcmp(header.data(), "ARTM", 4) == 0 &&
        header[4] == 1 && header[6] == 0 && header[7] == 0 &&
        sequence == 0 &&
        payload_bytes <= kMaximumTerminalFrameBytes &&
        equal_capability(header.data() + 16,
                         request.launch_binding_hash, 32);
    if (!header_valid) {
      SecureZeroMemory(header.data(), header.size());
      return false;
    }
    std::vector<std::uint8_t> payload(payload_bytes);
    if (payload_bytes != 0 &&
        !read_exact(pipe, payload.data(), payload_bytes)) {
      SecureZeroMemory(header.data(), header.size());
      SecureZeroMemory(payload.data(), payload.size());
      return false;
    }
    bool accepted = false;
    if (kind == 1 && !workspace_seen && !relative_seen &&
        payload_bytes == request.workspace_byte_count) {
      workspace = payload;
      workspace_seen = true;
      accepted = true;
    } else if (kind == 2 && workspace_seen && !relative_seen &&
               payload_bytes == request.relative_cwd_byte_count) {
      relative_cwd = payload;
      relative_seen = true;
      accepted = true;
    }
    SecureZeroMemory(header.data(), header.size());
    SecureZeroMemory(payload.data(), payload.size());
    if (!accepted) return false;
  }
  std::array<std::uint8_t, 32> workspace_hash{};
  std::array<std::uint8_t, 32> relative_hash{};
  const bool valid =
      workspace_seen && relative_seen &&
      sha256_bytes(workspace.data(), workspace.size(), workspace_hash) &&
      sha256_bytes(relative_cwd.data(), relative_cwd.size(), relative_hash) &&
      equal_capability(workspace_hash.data(), request.workspace_hash, 32) &&
      equal_capability(relative_hash.data(), request.relative_cwd_hash, 32);
  SecureZeroMemory(workspace_hash.data(), workspace_hash.size());
  SecureZeroMemory(relative_hash.data(), relative_hash.size());
  return valid;
}

bool write_terminal_frame(
    HANDLE pipe, std::mutex& write_mutex,
    const TerminalLaunchRequest& request, std::uint8_t kind,
    std::uint32_t sequence, const void* payload,
    std::uint32_t payload_bytes) {
  if (payload_bytes > kMaximumTerminalFrameBytes) return false;
  std::array<std::uint8_t, kTerminalDataHeaderBytes> header{};
  std::memcpy(header.data(), "ARTM", 4);
  header[4] = 1;
  header[5] = kind;
  write_big_endian_u32(header.data() + 8, sequence);
  write_big_endian_u32(header.data() + 12, payload_bytes);
  std::memcpy(header.data() + 16, request.launch_binding_hash, 32);
  std::scoped_lock lock(write_mutex);
  const bool written =
      write_exact(pipe, header.data(),
                  static_cast<DWORD>(header.size())) &&
      (payload_bytes == 0 ||
       write_exact(pipe, payload, payload_bytes));
  SecureZeroMemory(header.data(), header.size());
  return written;
}

void pump_terminal_output(
    HANDLE source, HANDLE destination, std::mutex& write_mutex,
    const TerminalLaunchRequest& request,
    std::atomic_bool& channel_alive) {
  std::array<std::uint8_t, 64 * 1024> chunk{};
  std::uint32_t sequence = 0;
  while (channel_alive.load()) {
    DWORD read = 0;
    if (!ReadFile(source, chunk.data(),
                  static_cast<DWORD>(chunk.size()), &read, nullptr)) {
      if (GetLastError() != ERROR_BROKEN_PIPE) {
        channel_alive.store(false);
      }
      break;
    }
    if (read == 0) break;
    if (!write_terminal_frame(destination, write_mutex, request, 9,
                              sequence, chunk.data(), read)) {
      channel_alive.store(false);
      break;
    }
    ++sequence;
    SecureZeroMemory(chunk.data(), chunk.size());
  }
  SecureZeroMemory(chunk.data(), chunk.size());
  if (channel_alive.load() &&
      !write_terminal_frame(destination, write_mutex, request, 14,
                            sequence, nullptr, 0)) {
    channel_alive.store(false);
  }
}

enum class terminal_activation {
  resume,
  terminate,
  invalid,
};

terminal_activation read_terminal_activation(
    HANDLE pipe, const TerminalLaunchRequest& request,
    const std::array<std::uint8_t, 32>& arm_nonce) {
  std::array<std::uint8_t, kTerminalDataHeaderBytes> header{};
  if (!read_exact(pipe, header.data(),
                  static_cast<DWORD>(header.size()))) {
    SecureZeroMemory(header.data(), header.size());
    return terminal_activation::invalid;
  }
  const std::uint8_t kind = header[5];
  const std::uint32_t sequence =
      read_big_endian_u32(header.data() + 8);
  const std::uint32_t payload_bytes =
      read_big_endian_u32(header.data() + 12);
  const bool common =
      std::memcmp(header.data(), "ARTM", 4) == 0 &&
      header[4] == 1 && header[6] == 0 && header[7] == 0 &&
      sequence == 0 &&
      equal_capability(header.data() + 16,
                       request.launch_binding_hash, 32);
  SecureZeroMemory(header.data(), header.size());
  if (!common) return terminal_activation::invalid;
  if (kind == 6 && payload_bytes == 0) {
    return terminal_activation::terminate;
  }
  if (kind != 7 || payload_bytes != 64) {
    return terminal_activation::invalid;
  }
  std::array<std::uint8_t, 64> payload{};
  if (!read_exact(pipe, payload.data(),
                  static_cast<DWORD>(payload.size()))) {
    SecureZeroMemory(payload.data(), payload.size());
    return terminal_activation::invalid;
  }
  const bool valid =
      equal_capability(payload.data(), arm_nonce.data(),
                       arm_nonce.size()) &&
      !bytes_zero(payload.data() + 32, 32);
  SecureZeroMemory(payload.data(), payload.size());
  return valid ? terminal_activation::resume
               : terminal_activation::invalid;
}

bool read_terminal_exit_ack(
    HANDLE pipe, const TerminalLaunchRequest& request,
    const std::array<std::uint8_t, 32>& controller_id) {
  std::array<std::uint8_t, kTerminalDataHeaderBytes> header{};
  if (!read_exact(pipe, header.data(),
                  static_cast<DWORD>(header.size()))) {
    SecureZeroMemory(header.data(), header.size());
    return false;
  }
  const bool valid_header =
      std::memcmp(header.data(), "ARTM", 4) == 0 &&
      header[4] == 1 && header[5] == 8 &&
      header[6] == 0 && header[7] == 0 &&
      read_big_endian_u32(header.data() + 8) == 0 &&
      read_big_endian_u32(header.data() + 12) == 32 &&
      equal_capability(header.data() + 16,
                       request.launch_binding_hash, 32);
  SecureZeroMemory(header.data(), header.size());
  if (!valid_header) return false;
  std::array<std::uint8_t, 32> payload{};
  const bool read =
      read_exact(pipe, payload.data(),
                 static_cast<DWORD>(payload.size()));
  const bool valid =
      read && equal_capability(payload.data(), controller_id.data(),
                               controller_id.size());
  SecureZeroMemory(payload.data(), payload.size());
  return valid;
}

bool utf8_to_wide(const std::vector<std::uint8_t>& input,
                  std::wstring& output) {
  if (input.empty() || input.size() > (std::numeric_limits<int>::max)()) {
    return false;
  }
  const int required = MultiByteToWideChar(
      CP_UTF8, MB_ERR_INVALID_CHARS,
      reinterpret_cast<const char*>(input.data()),
      static_cast<int>(input.size()), nullptr, 0);
  if (required <= 0) return false;
  output.resize(static_cast<std::size_t>(required));
  return MultiByteToWideChar(
             CP_UTF8, MB_ERR_INVALID_CHARS,
             reinterpret_cast<const char*>(input.data()),
             static_cast<int>(input.size()), output.data(), required) ==
         required;
}

std::wstring trim_trailing_separator(std::wstring value) {
  while (value.size() > 3 &&
         (value.back() == L'\\' || value.back() == L'/')) {
    value.pop_back();
  }
  return value;
}

bool canonical_workspace(const std::vector<std::uint8_t>& encoded,
                         std::wstring& canonical) {
  std::wstring requested;
  if (!utf8_to_wide(encoded, requested) || requested.size() < 3 ||
      requested[1] != L':' ||
      (requested[2] != L'\\' && requested[2] != L'/') ||
      requested.rfind(L"\\\\", 0) == 0 ||
      requested.find(L'\0') != std::wstring::npos) {
    return false;
  }
  std::vector<wchar_t> full(32768);
  const DWORD full_length =
      GetFullPathNameW(requested.c_str(), static_cast<DWORD>(full.size()),
                       full.data(), nullptr);
  if (full_length == 0 || full_length >= full.size()) return false;
  std::wstring normalized(full.data(), full_length);
  unique_handle directory(CreateFileW(
      normalized.c_str(), FILE_READ_ATTRIBUTES,
      FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, nullptr,
      OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS, nullptr));
  if (!directory) return false;
  FILE_ATTRIBUTE_TAG_INFO tag{};
  if (!GetFileInformationByHandleEx(directory.get(), FileAttributeTagInfo,
                                    &tag, sizeof(tag)) ||
      (tag.FileAttributes & FILE_ATTRIBUTE_DIRECTORY) == 0 ||
      (tag.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0) {
    return false;
  }
  std::vector<wchar_t> final_path(32768);
  const DWORD final_length = GetFinalPathNameByHandleW(
      directory.get(), final_path.data(),
      static_cast<DWORD>(final_path.size()), FILE_NAME_NORMALIZED |
                                                VOLUME_NAME_DOS);
  if (final_length == 0 || final_length >= final_path.size()) return false;
  std::wstring resolved(final_path.data(), final_length);
  if (resolved.rfind(L"\\\\?\\", 0) == 0) resolved.erase(0, 4);
  normalized = trim_trailing_separator(normalized);
  resolved = trim_trailing_separator(resolved);
  if (CompareStringOrdinal(normalized.c_str(), -1, resolved.c_str(), -1,
                           TRUE) != CSTR_EQUAL) {
    return false;
  }
  canonical = resolved;
  return true;
}

bool case_equal(std::wstring_view left, std::wstring_view right);

bool safe_terminal_cwd(
    const std::wstring& workspace,
    const std::vector<std::uint8_t>& relative_encoded,
    std::wstring& cwd) {
  std::wstring relative;
  if (!utf8_to_wide(relative_encoded, relative) ||
      relative.empty() || relative.size() > 1024 ||
      relative.find(L'\0') != std::wstring::npos ||
      relative.find(L':') != std::wstring::npos ||
      relative.front() == L'\\' || relative.front() == L'/' ||
      relative.find(L"\\") != std::wstring::npos) {
    return false;
  }
  if (relative != L".") {
    std::size_t start = 0;
    while (start <= relative.size()) {
      const std::size_t end = relative.find(L'/', start);
      const std::wstring_view component(
          relative.data() + start,
          (end == std::wstring::npos ? relative.size() : end) - start);
      if (component.empty() || component == L"." ||
          component == L"..") {
        return false;
      }
      if (end == std::wstring::npos) break;
      start = end + 1;
    }
  }
  std::wstring candidate =
      relative == L"." ? workspace : workspace + L"\\" + relative;
  std::vector<std::uint8_t> encoded;
  const int required = WideCharToMultiByte(
      CP_UTF8, WC_ERR_INVALID_CHARS, candidate.data(),
      static_cast<int>(candidate.size()), nullptr, 0, nullptr, nullptr);
  if (required <= 0) return false;
  encoded.resize(static_cast<std::size_t>(required));
  if (WideCharToMultiByte(
          CP_UTF8, WC_ERR_INVALID_CHARS, candidate.data(),
          static_cast<int>(candidate.size()),
          reinterpret_cast<char*>(encoded.data()), required,
          nullptr, nullptr) != required) {
    SecureZeroMemory(encoded.data(), encoded.size());
    return false;
  }
  std::wstring canonical;
  const bool resolved = canonical_workspace(encoded, canonical);
  SecureZeroMemory(encoded.data(), encoded.size());
  if (!resolved) return false;
  const std::wstring prefix = workspace + L"\\";
  const bool inside =
      case_equal(canonical, workspace) ||
      (canonical.size() > prefix.size() &&
       CompareStringOrdinal(
           canonical.data(), static_cast<int>(prefix.size()),
           prefix.data(), static_cast<int>(prefix.size()), TRUE) ==
           CSTR_EQUAL);
  if (!inside) return false;
  cwd = canonical;
  return true;
}

bool fixed_powershell_executable(std::wstring& executable) {
  std::array<wchar_t, MAX_PATH> windows{};
  const UINT length =
      GetWindowsDirectoryW(windows.data(),
                           static_cast<UINT>(windows.size()));
  if (length == 0 || length >= windows.size()) return false;
  executable =
      std::wstring(windows.data(), length) +
      L"\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
  unique_handle file(CreateFileW(
      executable.c_str(), FILE_READ_ATTRIBUTES | FILE_EXECUTE,
      FILE_SHARE_READ, nullptr, OPEN_EXISTING,
      FILE_ATTRIBUTE_NORMAL | FILE_FLAG_OPEN_REPARSE_POINT, nullptr));
  if (!file) return false;
  FILE_ATTRIBUTE_TAG_INFO tag{};
  return GetFileInformationByHandleEx(
             file.get(), FileAttributeTagInfo, &tag, sizeof(tag)) &&
         (tag.FileAttributes & FILE_ATTRIBUTE_DIRECTORY) == 0 &&
         (tag.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) == 0;
}

std::string lower_hex(const std::uint8_t* bytes, std::size_t count) {
  constexpr char kHex[] = "0123456789abcdef";
  std::string result(count * 2, '\0');
  for (std::size_t index = 0; index < count; ++index) {
    result[index * 2] = kHex[bytes[index] >> 4];
    result[index * 2 + 1] = kHex[bytes[index] & 0x0f];
  }
  return result;
}

bool verified_bundle(const RuntimeLaunchRequest& request,
                     const std::string& bundle_id,
                     std::wstring& executable) {
  const std::wstring wide_bundle(bundle_id.begin(), bundle_id.end());
  const std::wstring root =
      L"C:\\Program Files\\Ari Runtime Broker\\bundles\\" + wide_bundle;
  const std::wstring manifest = root + L"\\bundle-manifest.json";
  executable = root + L"\\bin\\codex.exe";
  unique_handle manifest_file(CreateFileW(
      manifest.c_str(), GENERIC_READ, FILE_SHARE_READ, nullptr, OPEN_EXISTING,
      FILE_ATTRIBUTE_NORMAL | FILE_FLAG_OPEN_REPARSE_POINT, nullptr));
  unique_handle executable_file(CreateFileW(
      executable.c_str(), FILE_READ_ATTRIBUTES | FILE_EXECUTE, FILE_SHARE_READ,
      nullptr, OPEN_EXISTING,
      FILE_ATTRIBUTE_NORMAL | FILE_FLAG_OPEN_REPARSE_POINT, nullptr));
  if (!manifest_file || !executable_file) return false;
  FILE_ATTRIBUTE_TAG_INFO manifest_tag{};
  FILE_ATTRIBUTE_TAG_INFO executable_tag{};
  if (!GetFileInformationByHandleEx(manifest_file.get(), FileAttributeTagInfo,
                                    &manifest_tag, sizeof(manifest_tag)) ||
      !GetFileInformationByHandleEx(executable_file.get(), FileAttributeTagInfo,
                                    &executable_tag, sizeof(executable_tag)) ||
      (manifest_tag.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0 ||
      (executable_tag.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0) {
    return false;
  }
  LARGE_INTEGER size{};
  if (!GetFileSizeEx(manifest_file.get(), &size) || size.QuadPart <= 0 ||
      size.QuadPart > 64 * 1024) {
    return false;
  }
  std::vector<char> bytes(static_cast<std::size_t>(size.QuadPart));
  DWORD read = 0;
  if (!ReadFile(manifest_file.get(), bytes.data(),
                static_cast<DWORD>(bytes.size()), &read, nullptr) ||
      read != bytes.size()) {
    SecureZeroMemory(bytes.data(), bytes.size());
    return false;
  }
  const std::string text(bytes.data(), bytes.size());
  SecureZeroMemory(bytes.data(), bytes.size());
  const std::string expected_hash =
      "\"manifestHash\":\"" +
      lower_hex(request.bundle_manifest_hash, 32) + "\"";
  const std::string expected_bundle =
      "\"bundleId\":\"" + bundle_id + "\"";
  return text.find(expected_hash) != std::string::npos &&
         text.find(expected_bundle) != std::string::npos;
}

bool verified_mcp_bundle(const McpLaunchRequest& request,
                         const std::string& bundle_id,
                         std::wstring& executable) {
  const std::wstring wide_bundle(bundle_id.begin(), bundle_id.end());
  const std::wstring root =
      L"C:\\Program Files\\Ari Runtime Broker\\tool-bundles\\" +
      wide_bundle;
  const std::wstring manifest = root + L"\\bundle-manifest.json";
  executable = root + L"\\bin\\mcp-server.exe";
  unique_handle manifest_file(CreateFileW(
      manifest.c_str(), GENERIC_READ, FILE_SHARE_READ, nullptr, OPEN_EXISTING,
      FILE_ATTRIBUTE_NORMAL | FILE_FLAG_OPEN_REPARSE_POINT, nullptr));
  unique_handle executable_file(CreateFileW(
      executable.c_str(), FILE_READ_ATTRIBUTES | FILE_EXECUTE, FILE_SHARE_READ,
      nullptr, OPEN_EXISTING,
      FILE_ATTRIBUTE_NORMAL | FILE_FLAG_OPEN_REPARSE_POINT, nullptr));
  if (!manifest_file || !executable_file) return false;
  FILE_ATTRIBUTE_TAG_INFO manifest_tag{};
  FILE_ATTRIBUTE_TAG_INFO executable_tag{};
  if (!GetFileInformationByHandleEx(manifest_file.get(), FileAttributeTagInfo,
                                    &manifest_tag, sizeof(manifest_tag)) ||
      !GetFileInformationByHandleEx(executable_file.get(), FileAttributeTagInfo,
                                    &executable_tag, sizeof(executable_tag)) ||
      (manifest_tag.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0 ||
      (executable_tag.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0) {
    return false;
  }
  LARGE_INTEGER size{};
  if (!GetFileSizeEx(manifest_file.get(), &size) || size.QuadPart <= 0 ||
      size.QuadPart > 64 * 1024) {
    return false;
  }
  std::vector<char> bytes(static_cast<std::size_t>(size.QuadPart));
  DWORD read = 0;
  if (!ReadFile(manifest_file.get(), bytes.data(),
                static_cast<DWORD>(bytes.size()), &read, nullptr) ||
      read != bytes.size()) {
    SecureZeroMemory(bytes.data(), bytes.size());
    return false;
  }
  const std::string text(bytes.data(), bytes.size());
  SecureZeroMemory(bytes.data(), bytes.size());
  const std::string expected_hash =
      "\"manifestHash\":\"" + lower_hex(request.bundle_manifest_hash, 32) +
      "\"";
  const std::string expected_bundle =
      "\"bundleId\":\"" + bundle_id + "\"";
  return text.find(expected_hash) != std::string::npos &&
         text.find(expected_bundle) != std::string::npos;
}

bool case_equal(std::wstring_view left, std::wstring_view right) {
  return CompareStringOrdinal(left.data(), static_cast<int>(left.size()),
                              right.data(), static_cast<int>(right.size()),
                              TRUE) == CSTR_EQUAL;
}

bool token_profile_path(HANDLE token, std::wstring& profile) {
  DWORD bytes = 0;
  GetTokenInformation(token, TokenUser, nullptr, 0, &bytes);
  if (bytes == 0 || GetLastError() != ERROR_INSUFFICIENT_BUFFER) {
    return false;
  }
  std::vector<std::uint8_t> storage(bytes);
  if (!GetTokenInformation(token, TokenUser, storage.data(), bytes, &bytes)) {
    return false;
  }
  const auto* user = reinterpret_cast<const TOKEN_USER*>(storage.data());
  LPWSTR sid_text = nullptr;
  if (!ConvertSidToStringSidW(user->User.Sid, &sid_text)) return false;
  local_ptr sid_storage(sid_text);
  const std::wstring key_path =
      L"SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\ProfileList\\" +
      std::wstring(sid_text);
  HKEY key_raw = nullptr;
  if (RegOpenKeyExW(HKEY_LOCAL_MACHINE, key_path.c_str(), 0, KEY_READ,
                    &key_raw) != ERROR_SUCCESS) {
    return false;
  }
  unique_handle key(reinterpret_cast<HANDLE>(key_raw));
  DWORD type = 0;
  DWORD value_bytes = 0;
  if (RegQueryValueExW(key_raw, L"ProfileImagePath", nullptr, &type, nullptr,
                       &value_bytes) != ERROR_SUCCESS ||
      (type != REG_SZ && type != REG_EXPAND_SZ) ||
      value_bytes < sizeof(wchar_t) || value_bytes > 64 * 1024) {
    key.release();
    RegCloseKey(key_raw);
    return false;
  }
  std::vector<wchar_t> value(value_bytes / sizeof(wchar_t) + 1);
  if (RegQueryValueExW(
          key_raw, L"ProfileImagePath", nullptr, &type,
          reinterpret_cast<LPBYTE>(value.data()), &value_bytes) !=
      ERROR_SUCCESS) {
    key.release();
    RegCloseKey(key_raw);
    return false;
  }
  key.release();
  RegCloseKey(key_raw);
  std::wstring raw(value.data());
  if (type == REG_EXPAND_SZ) {
    std::vector<wchar_t> expanded(32768);
    const DWORD length = ExpandEnvironmentStringsW(
        raw.c_str(), expanded.data(), static_cast<DWORD>(expanded.size()));
    if (length == 0 || length > expanded.size()) return false;
    raw.assign(expanded.data(), length - 1);
  }
  if (raw.size() < 3 || raw[1] != L':' ||
      GetFileAttributesW(raw.c_str()) == INVALID_FILE_ATTRIBUTES) {
    return false;
  }
  profile = trim_trailing_separator(raw);
  return true;
}

bool safe_user_environment(HANDLE token, std::vector<wchar_t>& result) {
  LPVOID raw = nullptr;
  const bool environment_created =
      CreateEnvironmentBlock(&raw, token, FALSE) != FALSE && raw != nullptr;
  const std::array<std::wstring_view, 9> allowed{
      L"APPDATA", L"CODEX_HOME", L"HOME", L"LOCALAPPDATA", L"SystemRoot",
      L"TEMP", L"TMP", L"USERPROFILE", L"WINDIR"};
  std::vector<std::wstring> entries;
  if (environment_created) {
    for (const wchar_t* cursor = static_cast<const wchar_t*>(raw);
         *cursor != L'\0';) {
      const std::wstring entry(cursor);
      cursor += entry.size() + 1;
      const auto separator = entry.find(L'=');
      if (separator == std::wstring::npos || separator == 0) continue;
      const std::wstring_view name(entry.data(), separator);
      if (std::any_of(allowed.begin(), allowed.end(),
                      [&](std::wstring_view candidate) {
                        return case_equal(name, candidate);
                      })) {
        entries.push_back(entry);
      }
    }
    DestroyEnvironmentBlock(raw);
  }
  if (entries.empty()) {
    std::wstring profile;
    wchar_t windows_directory[MAX_PATH]{};
    const UINT windows_length =
        GetWindowsDirectoryW(windows_directory, MAX_PATH);
    if (!token_profile_path(token, profile) || windows_length == 0 ||
        windows_length >= MAX_PATH) {
      return false;
    }
    const std::wstring windows(windows_directory, windows_length);
    const std::wstring roaming = profile + L"\\AppData\\Roaming";
    const std::wstring local = profile + L"\\AppData\\Local";
    entries = {
        L"APPDATA=" + roaming,
        L"CODEX_HOME=" + profile + L"\\.codex",
        L"HOME=" + profile,
        L"LOCALAPPDATA=" + local,
        L"SystemRoot=" + windows,
        L"TEMP=" + local + L"\\Temp",
        L"TMP=" + local + L"\\Temp",
        L"USERPROFILE=" + profile,
        L"WINDIR=" + windows,
    };
  }
  std::sort(entries.begin(), entries.end(),
            [](const std::wstring& left, const std::wstring& right) {
              return CompareStringOrdinal(left.c_str(), -1, right.c_str(), -1,
                                          TRUE) == CSTR_LESS_THAN;
            });
  for (const auto& entry : entries) {
    result.insert(result.end(), entry.begin(), entry.end());
    result.push_back(L'\0');
  }
  result.push_back(L'\0');
  return !entries.empty();
}

bool append_mcp_credentials(std::vector<wchar_t>& environment,
                            std::vector<mcp_credential>& credentials) {
  std::vector<std::wstring> entries;
  for (const wchar_t* cursor = environment.data();
       cursor < environment.data() + environment.size() && *cursor != L'\0';) {
    std::wstring entry(cursor);
    cursor += entry.size() + 1;
    entries.push_back(std::move(entry));
  }
  std::vector<std::wstring> credential_names;
  const auto wipe_temporaries = [&]() {
    for (auto& entry : entries) {
      SecureZeroMemory(entry.data(), entry.size() * sizeof(wchar_t));
    }
    for (auto& name : credential_names) {
      SecureZeroMemory(name.data(), name.size() * sizeof(wchar_t));
    }
  };
  for (auto& credential : credentials) {
    if (credential.value.empty() ||
        std::find(credential.value.begin(), credential.value.end(), 0) !=
            credential.value.end()) {
      wipe_temporaries();
      return false;
    }
    std::wstring name = L"ARI_MCP_CREDENTIAL_";
    for (unsigned char value : credential.slot_id) {
      if (value >= 'a' && value <= 'z') {
        name.push_back(static_cast<wchar_t>(value - 'a' + 'A'));
      } else if ((value >= 'A' && value <= 'Z') ||
                 (value >= '0' && value <= '9')) {
        name.push_back(static_cast<wchar_t>(value));
      } else {
        name.push_back(L'_');
      }
    }
    if (std::find(credential_names.begin(), credential_names.end(), name) !=
        credential_names.end()) {
      SecureZeroMemory(name.data(), name.size() * sizeof(wchar_t));
      wipe_temporaries();
      return false;
    }
    const int required = MultiByteToWideChar(
        CP_UTF8, MB_ERR_INVALID_CHARS,
        reinterpret_cast<const char*>(credential.value.data()),
        static_cast<int>(credential.value.size()), nullptr, 0);
    if (required <= 0 || required > 64 * 1024) {
      SecureZeroMemory(name.data(), name.size() * sizeof(wchar_t));
      wipe_temporaries();
      return false;
    }
    std::wstring value(static_cast<std::size_t>(required), L'\0');
    if (MultiByteToWideChar(
            CP_UTF8, MB_ERR_INVALID_CHARS,
            reinterpret_cast<const char*>(credential.value.data()),
            static_cast<int>(credential.value.size()), value.data(),
            required) != required) {
      SecureZeroMemory(name.data(), name.size() * sizeof(wchar_t));
      SecureZeroMemory(value.data(), value.size() * sizeof(wchar_t));
      wipe_temporaries();
      return false;
    }
    credential_names.push_back(name);
    entries.push_back(name + L"=" + value);
    SecureZeroMemory(name.data(), name.size() * sizeof(wchar_t));
    SecureZeroMemory(value.data(), value.size() * sizeof(wchar_t));
  }
  std::sort(entries.begin(), entries.end(),
            [](const std::wstring& left, const std::wstring& right) {
              return CompareStringOrdinal(left.c_str(), -1, right.c_str(), -1,
                                          TRUE) == CSTR_LESS_THAN;
            });
  SecureZeroMemory(environment.data(),
                   environment.size() * sizeof(wchar_t));
  environment.clear();
  for (const auto& entry : entries) {
    environment.insert(environment.end(), entry.begin(), entry.end());
    environment.push_back(L'\0');
  }
  environment.push_back(L'\0');
  wipe_temporaries();
  return true;
}

std::wstring runtime_reasoning(std::uint32_t value) {
  constexpr std::array<std::wstring_view, 8> values{
      L"auto", L"minimal", L"low", L"medium",
      L"high", L"xhigh", L"max", L"ultra"};
  return std::wstring(values[value]);
}

bool write_runtime_frame(HANDLE pipe, std::mutex& write_mutex,
                         const RuntimeLaunchRequest& request,
                         std::uint8_t kind, std::uint32_t sequence,
                         const void* payload, std::uint32_t payload_bytes) {
  if (payload_bytes > kMaximumRuntimeFrameBytes) return false;
  std::array<std::uint8_t, kRuntimeDataHeaderBytes> header{};
  std::memcpy(header.data(), "ARI2", 4);
  header[4] = 2;
  header[5] = kind;
  write_big_endian_u32(header.data() + 8, sequence);
  write_big_endian_u32(header.data() + 12, payload_bytes);
  std::memcpy(header.data() + 16, request.launch_binding_hash, 32);
  std::scoped_lock lock(write_mutex);
  const bool written =
      write_exact(pipe, header.data(), static_cast<DWORD>(header.size())) &&
      (payload_bytes == 0 ||
       write_exact(pipe, payload, payload_bytes));
  SecureZeroMemory(header.data(), header.size());
  return written;
}

void pump_runtime_output(HANDLE source, HANDLE destination,
                         std::mutex& write_mutex,
                         const RuntimeLaunchRequest& request,
                         std::uint8_t data_kind, std::uint8_t close_kind,
                         std::atomic_bool& channel_alive) {
  std::array<std::uint8_t, 64 * 1024> chunk{};
  std::uint32_t sequence = 0;
  while (channel_alive.load()) {
    DWORD read = 0;
    if (!ReadFile(source, chunk.data(), static_cast<DWORD>(chunk.size()),
                  &read, nullptr)) {
      if (GetLastError() != ERROR_BROKEN_PIPE) channel_alive.store(false);
      break;
    }
    if (read == 0) break;
    if (!write_runtime_frame(destination, write_mutex, request, data_kind,
                             sequence, chunk.data(), read)) {
      channel_alive.store(false);
      break;
    }
    ++sequence;
    SecureZeroMemory(chunk.data(), chunk.size());
  }
  SecureZeroMemory(chunk.data(), chunk.size());
  if (channel_alive.load() &&
      !write_runtime_frame(destination, write_mutex, request, close_kind,
                           sequence, nullptr, 0)) {
    channel_alive.store(false);
  }
}

bool read_runtime_cancel(HANDLE pipe,
                         const RuntimeLaunchRequest& request) {
  std::array<std::uint8_t, kRuntimeDataHeaderBytes> header{};
  const bool valid =
      read_exact(pipe, header.data(), static_cast<DWORD>(header.size())) &&
      std::memcmp(header.data(), "ARI2", 4) == 0 && header[4] == 2 &&
      header[5] == 10 && header[6] == 0 && header[7] == 0 &&
      read_big_endian_u32(header.data() + 8) == 0 &&
      read_big_endian_u32(header.data() + 12) == 0 &&
      equal_capability(header.data() + 16, request.launch_binding_hash, 32);
  SecureZeroMemory(header.data(), header.size());
  return valid;
}

enum class runtime_activation {
  resume,
  cancel,
  invalid,
};

runtime_activation read_runtime_activation(
    HANDLE pipe, const RuntimeLaunchRequest& request,
    const std::array<std::uint8_t, 32>& arm_nonce) {
  std::array<std::uint8_t, kRuntimeDataHeaderBytes> header{};
  if (!read_exact(pipe, header.data(), static_cast<DWORD>(header.size()))) {
    SecureZeroMemory(header.data(), header.size());
    return runtime_activation::invalid;
  }
  const std::uint8_t kind = header[5];
  const std::uint32_t sequence = read_big_endian_u32(header.data() + 8);
  const std::uint32_t payload_bytes =
      read_big_endian_u32(header.data() + 12);
  const bool common =
      std::memcmp(header.data(), "ARI2", 4) == 0 && header[4] == 2 &&
      header[6] == 0 && header[7] == 0 && sequence == 0 &&
      equal_capability(header.data() + 16, request.launch_binding_hash, 32);
  SecureZeroMemory(header.data(), header.size());
  if (!common) return runtime_activation::invalid;
  if (kind == 10 && payload_bytes == 0) return runtime_activation::cancel;
  if (kind != 11 || payload_bytes != 64) {
    return runtime_activation::invalid;
  }
  std::array<std::uint8_t, 64> payload{};
  if (!read_exact(pipe, payload.data(),
                  static_cast<DWORD>(payload.size()))) {
    SecureZeroMemory(payload.data(), payload.size());
    return runtime_activation::invalid;
  }
  const bool valid =
      equal_capability(payload.data(), arm_nonce.data(), arm_nonce.size()) &&
      !bytes_zero(payload.data() + 32, 32);
  SecureZeroMemory(payload.data(), payload.size());
  return valid ? runtime_activation::resume
               : runtime_activation::invalid;
}

bool read_runtime_exit_ack(
    HANDLE pipe, const RuntimeLaunchRequest& request,
    const std::array<std::uint8_t, 32>& controller_id) {
  std::array<std::uint8_t, kRuntimeDataHeaderBytes> header{};
  if (!read_exact(pipe, header.data(),
                  static_cast<DWORD>(header.size()))) {
    SecureZeroMemory(header.data(), header.size());
    return false;
  }
  const std::uint32_t sequence =
      read_big_endian_u32(header.data() + 8);
  const std::uint32_t payload_bytes =
      read_big_endian_u32(header.data() + 12);
  const bool header_valid =
      std::memcmp(header.data(), "ARI2", 4) == 0 &&
      header[4] == 2 && header[5] == 14 &&
      header[6] == 0 && header[7] == 0 &&
      sequence == 0 && payload_bytes == controller_id.size() &&
      equal_capability(header.data() + 16,
                       request.launch_binding_hash, 32);
  SecureZeroMemory(header.data(), header.size());
  if (!header_valid) {
    SetLastError(ERROR_INVALID_DATA);
    return false;
  }
  std::array<std::uint8_t, 32> payload{};
  if (!read_exact(pipe, payload.data(),
                  static_cast<DWORD>(payload.size()))) {
    SecureZeroMemory(payload.data(), payload.size());
    return false;
  }
  const bool payload_valid =
      equal_capability(payload.data(), controller_id.data(),
                       controller_id.size());
  SecureZeroMemory(payload.data(), payload.size());
  if (!payload_valid) SetLastError(ERROR_INVALID_DATA);
  return payload_valid;
}

bool write_mcp_frame(HANDLE pipe, std::mutex& write_mutex,
                     const McpLaunchRequest& request, std::uint8_t kind,
                     std::uint32_t sequence, const std::uint8_t* payload,
                     std::uint32_t payload_bytes) {
  if (payload_bytes > kMaximumMcpFrameBytes ||
      (payload_bytes != 0 && payload == nullptr)) {
    return false;
  }
  std::array<std::uint8_t, kMcpDataHeaderBytes> header{};
  std::memcpy(header.data(), "AMCP", 4);
  header[4] = 1;
  header[5] = kind;
  write_big_endian_u32(header.data() + 8, sequence);
  write_big_endian_u32(header.data() + 12, payload_bytes);
  std::memcpy(header.data() + 16, request.launch_binding_hash, 32);
  std::scoped_lock lock(write_mutex);
  const bool written =
      write_exact(pipe, header.data(), static_cast<DWORD>(header.size())) &&
      (payload_bytes == 0 || write_exact(pipe, payload, payload_bytes));
  SecureZeroMemory(header.data(), header.size());
  return written;
}

void pump_mcp_output(HANDLE source, HANDLE destination,
                     std::mutex& write_mutex,
                     const McpLaunchRequest& request,
                     std::uint8_t data_kind, std::uint8_t close_kind,
                     std::atomic_bool& channel_alive) {
  std::array<std::uint8_t, 8192> buffer{};
  std::uint32_t sequence = 0;
  while (channel_alive.load()) {
    DWORD read = 0;
    if (!ReadFile(source, buffer.data(), static_cast<DWORD>(buffer.size()),
                  &read, nullptr)) {
      if (GetLastError() == ERROR_BROKEN_PIPE) break;
      channel_alive.store(false);
      break;
    }
    if (read == 0) break;
    if (!write_mcp_frame(destination, write_mutex, request, data_kind,
                         sequence++, buffer.data(), read)) {
      channel_alive.store(false);
      break;
    }
    SecureZeroMemory(buffer.data(), read);
  }
  SecureZeroMemory(buffer.data(), buffer.size());
  if (channel_alive.load() &&
      !write_mcp_frame(destination, write_mutex, request, close_kind,
                       sequence, nullptr, 0)) {
    channel_alive.store(false);
  }
}

bool read_mcp_exit_ack(
    HANDLE pipe, const McpLaunchRequest& request,
    const std::array<std::uint8_t, 32>& controller_id) {
  std::vector<std::uint8_t> payload;
  const bool read = read_mcp_frame(pipe, request, 13, 0, 32, payload);
  const bool valid =
      read && payload.size() == controller_id.size() &&
      equal_capability(payload.data(), controller_id.data(),
                       controller_id.size());
  SecureZeroMemory(payload.data(), payload.size());
  return valid;
}

bool execute_mcp_runtime(HANDLE pipe, HANDLE restricted_user_token,
                         const McpLaunchRequest& request,
                         const std::string& bundle_id,
                         std::vector<std::uint8_t>& workspace_bytes,
                         std::vector<mcp_credential>& credentials,
                         std::uint32_t& failure_stage,
                         DWORD& failure_win32) {
  failure_stage = 121;
  failure_win32 = 0;
  std::wstring executable;
  std::wstring workspace;
  if (!verified_mcp_bundle(request, bundle_id, executable) ||
      (request.workspace_access == 1
           ? !canonical_workspace(workspace_bytes, workspace)
           : !token_profile_path(restricted_user_token, workspace))) {
    return false;
  }
  failure_stage = 122;
  unique_handle job;
  if (!create_kill_on_close_job(job)) return false;
  SECURITY_ATTRIBUTES inheritable{sizeof(SECURITY_ATTRIBUTES), nullptr, TRUE};
  HANDLE stdin_read_raw = nullptr;
  HANDLE stdin_write_raw = nullptr;
  HANDLE stdout_read_raw = nullptr;
  HANDLE stdout_write_raw = nullptr;
  HANDLE stderr_read_raw = nullptr;
  HANDLE stderr_write_raw = nullptr;
  if (!CreatePipe(&stdin_read_raw, &stdin_write_raw, &inheritable, 0) ||
      !CreatePipe(&stdout_read_raw, &stdout_write_raw, &inheritable, 0) ||
      !CreatePipe(&stderr_read_raw, &stderr_write_raw, &inheritable, 0)) {
    return false;
  }
  unique_handle stdin_read(stdin_read_raw);
  unique_handle stdin_write(stdin_write_raw);
  unique_handle stdout_read(stdout_read_raw);
  unique_handle stdout_write(stdout_write_raw);
  unique_handle stderr_read(stderr_read_raw);
  unique_handle stderr_write(stderr_write_raw);
  if (!SetHandleInformation(stdin_write.get(), HANDLE_FLAG_INHERIT, 0) ||
      !SetHandleInformation(stdout_read.get(), HANDLE_FLAG_INHERIT, 0) ||
      !SetHandleInformation(stderr_read.get(), HANDLE_FLAG_INHERIT, 0)) {
    return false;
  }
  failure_stage = 123;
  attribute_list attributes(2);
  if (!attributes) return false;
  HANDLE jobs[] = {job.get()};
  std::array<HANDLE, 3> inherited{
      stdin_read.get(), stdout_write.get(), stderr_write.get()};
  if (!UpdateProcThreadAttribute(attributes.get(), 0,
                                 PROC_THREAD_ATTRIBUTE_JOB_LIST, jobs,
                                 sizeof(jobs), nullptr, nullptr) ||
      !UpdateProcThreadAttribute(
          attributes.get(), 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
          inherited.data(), sizeof(HANDLE) * inherited.size(), nullptr,
          nullptr)) {
    return false;
  }
  failure_stage = 124;
  std::vector<wchar_t> environment;
  if (!safe_user_environment(restricted_user_token, environment) ||
      !append_mcp_credentials(environment, credentials)) {
    return false;
  }
  std::wstring command = L"\"" + executable + L"\"";
  std::vector<wchar_t> mutable_command(command.begin(), command.end());
  mutable_command.push_back(L'\0');
  SecureZeroMemory(command.data(), command.size() * sizeof(wchar_t));
  STARTUPINFOEXW startup{};
  startup.StartupInfo.cb = sizeof(startup);
  startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
  startup.StartupInfo.hStdInput = stdin_read.get();
  startup.StartupInfo.hStdOutput = stdout_write.get();
  startup.StartupInfo.hStdError = stderr_write.get();
  startup.lpAttributeList = attributes.get();
  PROCESS_INFORMATION child{};
  const DWORD flags = CREATE_SUSPENDED | CREATE_UNICODE_ENVIRONMENT |
                      CREATE_NO_WINDOW | EXTENDED_STARTUPINFO_PRESENT;
  failure_stage = 125;
  const BOOL created = CreateProcessAsUserW(
      restricted_user_token, executable.c_str(), mutable_command.data(),
      nullptr, nullptr, TRUE, flags, environment.data(), workspace.c_str(),
      &startup.StartupInfo, &child);
  const DWORD creation_error = created ? 0 : GetLastError();
  SecureZeroMemory(mutable_command.data(),
                   mutable_command.size() * sizeof(wchar_t));
  SecureZeroMemory(environment.data(),
                   environment.size() * sizeof(wchar_t));
  SecureZeroMemory(workspace_bytes.data(), workspace_bytes.size());
  workspace_bytes.clear();
  for (auto& credential : credentials) {
    SecureZeroMemory(credential.value.data(), credential.value.size());
    SecureZeroMemory(credential.slot_id.data(), credential.slot_id.size());
  }
  credentials.clear();
  if (!created) {
    failure_win32 = creation_error;
    return false;
  }
  failure_stage = 126;
  unique_handle child_process(child.hProcess);
  unique_handle child_thread(child.hThread);
  stdin_read.reset();
  stdout_write.reset();
  stderr_write.reset();
  std::uint64_t child_creation_time = 0;
  if (child.dwProcessId == 0 ||
      !process_creation_time(child_process.get(), child_creation_time)) {
    failure_win32 = GetLastError();
    TerminateJobObject(job.get(), kMcpTerminateExitCode);
    return false;
  }
  std::mutex write_mutex;
  std::atomic_bool channel_alive{true};
  std::array<std::uint8_t, 32> controller_id{};
  std::array<std::uint8_t, 80> start_payload{};
  if (!secure_random(controller_id.data(), controller_id.size())) {
    TerminateJobObject(job.get(), kMcpTerminateExitCode);
    return false;
  }
  std::memcpy(start_payload.data(), &child.dwProcessId, sizeof(child.dwProcessId));
  std::memcpy(start_payload.data() + 8, &child_creation_time,
              sizeof(child_creation_time));
  std::memcpy(start_payload.data() + 16, controller_id.data(),
              controller_id.size());
  if (!write_mcp_frame(pipe, write_mutex, request, 9, 0,
                       start_payload.data(),
                       static_cast<std::uint32_t>(start_payload.size())) ||
      ResumeThread(child_thread.get()) == static_cast<DWORD>(-1)) {
    SecureZeroMemory(start_payload.data(), start_payload.size());
    TerminateJobObject(job.get(), kMcpTerminateExitCode);
    wait_for_job_empty(job.get());
    SecureZeroMemory(controller_id.data(), controller_id.size());
    return false;
  }
  SecureZeroMemory(start_payload.data(), start_payload.size());
  child_thread.reset();
  std::thread stdout_thread(pump_mcp_output, stdout_read.get(), pipe,
                            std::ref(write_mutex), std::cref(request),
                            static_cast<std::uint8_t>(5),
                            static_cast<std::uint8_t>(6),
                            std::ref(channel_alive));
  std::thread stderr_thread(pump_mcp_output, stderr_read.get(), pipe,
                            std::ref(write_mutex), std::cref(request),
                            static_cast<std::uint8_t>(7),
                            static_cast<std::uint8_t>(8),
                            std::ref(channel_alive));
  bool terminated_by_broker = false;
  bool stdin_closed = false;
  std::uint32_t stdin_sequence = 0;
  const ULONGLONG deadline = GetTickCount64() + kRuntimeTimeoutMs;
  while (!terminated_by_broker &&
         WaitForSingleObject(child_process.get(), 25) == WAIT_TIMEOUT) {
    DWORD available = 0;
    if (!channel_alive.load() ||
        !PeekNamedPipe(pipe, nullptr, 0, nullptr, &available, nullptr) ||
        GetTickCount64() >= deadline ||
        (g_stop_event &&
         WaitForSingleObject(g_stop_event.get(), 0) == WAIT_OBJECT_0)) {
      terminated_by_broker = true;
      channel_alive.store(false);
      TerminateJobObject(job.get(), kMcpTerminateExitCode);
      break;
    }
    if (available < kMcpDataHeaderBytes) continue;
    std::array<std::uint8_t, kMcpDataHeaderBytes> header{};
    if (!read_exact(pipe, header.data(), static_cast<DWORD>(header.size()))) {
      channel_alive.store(false);
      terminated_by_broker = true;
      TerminateJobObject(job.get(), kMcpTerminateExitCode);
      break;
    }
    const std::uint8_t kind = header[5];
    const std::uint32_t sequence = read_big_endian_u32(header.data() + 8);
    const std::uint32_t payload_bytes = read_big_endian_u32(header.data() + 12);
    const bool header_valid =
        std::memcmp(header.data(), "AMCP", 4) == 0 && header[4] == 1 &&
        header[6] == 0 && header[7] == 0 &&
        payload_bytes <= kMaximumMcpFrameBytes &&
        equal_capability(header.data() + 16, request.launch_binding_hash, 32);
    SecureZeroMemory(header.data(), header.size());
    if (!header_valid) {
      channel_alive.store(false);
      terminated_by_broker = true;
      TerminateJobObject(job.get(), kMcpTerminateExitCode);
      break;
    }
    std::vector<std::uint8_t> payload(payload_bytes);
    const bool payload_read =
        payload_bytes == 0 ||
        read_exact(pipe, payload.data(), payload_bytes);
    bool accepted = false;
    if (payload_read && kind == 3 && !stdin_closed &&
        sequence == stdin_sequence && payload_bytes > 0) {
      DWORD written = 0;
      accepted = WriteFile(stdin_write.get(), payload.data(), payload_bytes,
                           &written, nullptr) && written == payload_bytes;
      if (accepted) ++stdin_sequence;
    } else if (payload_read && kind == 4 && !stdin_closed &&
               sequence == stdin_sequence && payload_bytes == 0) {
      stdin_write.reset();
      stdin_closed = true;
      accepted = true;
    } else if (payload_read && kind == 11 && sequence == 0 &&
               payload_bytes == 0) {
      accepted = true;
      terminated_by_broker = true;
      TerminateJobObject(job.get(), kMcpTerminateExitCode);
    }
    SecureZeroMemory(payload.data(), payload.size());
    if (!accepted) {
      channel_alive.store(false);
      terminated_by_broker = true;
      TerminateJobObject(job.get(), kMcpTerminateExitCode);
    }
  }
  stdin_write.reset();
  WaitForSingleObject(child_process.get(), kIoTimeoutMs);
  DWORD exit_code = kMcpTerminateExitCode;
  GetExitCodeProcess(child_process.get(), &exit_code);
  stdout_thread.join();
  stderr_thread.join();
  if (!wait_for_job_empty(job.get())) {
    terminated_by_broker = true;
    TerminateJobObject(job.get(), kMcpTerminateExitCode);
    wait_for_job_empty(job.get());
  }
  if (!channel_alive.load()) {
    SecureZeroMemory(controller_id.data(), controller_id.size());
    return false;
  }
  std::array<std::uint8_t, 8> exit_payload{};
  std::memcpy(exit_payload.data(), &exit_code, sizeof(exit_code));
  const std::uint32_t terminated = terminated_by_broker ? 1u : 0u;
  std::memcpy(exit_payload.data() + 4, &terminated, sizeof(terminated));
  const bool exit_written = write_mcp_frame(
      pipe, write_mutex, request, 10, 0, exit_payload.data(),
      static_cast<std::uint32_t>(exit_payload.size()));
  SecureZeroMemory(exit_payload.data(), exit_payload.size());
  const bool acknowledged =
      exit_written && read_mcp_exit_ack(pipe, request, controller_id);
  SecureZeroMemory(controller_id.data(), controller_id.size());
  if (!acknowledged) failure_win32 = GetLastError();
  return acknowledged;
}

bool execute_codex_runtime(HANDLE pipe, HANDLE restricted_user_token,
                           const RuntimeLaunchRequest& request,
                           const std::string& bundle_id,
                           std::vector<std::uint8_t>& workspace_bytes,
                           std::vector<std::uint8_t>& prompt,
                           std::uint32_t& failure_stage,
                           DWORD& failure_win32) {
  failure_stage = 1;
  failure_win32 = 0;
  std::wstring workspace;
  std::wstring executable;
  if (!canonical_workspace(workspace_bytes, workspace) ||
      !verified_bundle(request, bundle_id, executable)) {
    return false;
  }
  failure_stage = 2;
  unique_handle job;
  if (!create_kill_on_close_job(job)) return false;
  failure_stage = 3;
  SECURITY_ATTRIBUTES inheritable{sizeof(SECURITY_ATTRIBUTES), nullptr, TRUE};
  HANDLE stdin_read_raw = nullptr;
  HANDLE stdin_write_raw = nullptr;
  HANDLE stdout_read_raw = nullptr;
  HANDLE stdout_write_raw = nullptr;
  HANDLE stderr_read_raw = nullptr;
  HANDLE stderr_write_raw = nullptr;
  if (!CreatePipe(&stdin_read_raw, &stdin_write_raw, &inheritable, 0) ||
      !CreatePipe(&stdout_read_raw, &stdout_write_raw, &inheritable, 0) ||
      !CreatePipe(&stderr_read_raw, &stderr_write_raw, &inheritable, 0)) {
    return false;
  }
  unique_handle stdin_read(stdin_read_raw);
  unique_handle stdin_write(stdin_write_raw);
  unique_handle stdout_read(stdout_read_raw);
  unique_handle stdout_write(stdout_write_raw);
  unique_handle stderr_read(stderr_read_raw);
  unique_handle stderr_write(stderr_write_raw);
  if (!SetHandleInformation(stdin_write.get(), HANDLE_FLAG_INHERIT, 0) ||
      !SetHandleInformation(stdout_read.get(), HANDLE_FLAG_INHERIT, 0) ||
      !SetHandleInformation(stderr_read.get(), HANDLE_FLAG_INHERIT, 0)) {
    return false;
  }

  failure_stage = 4;
  attribute_list attributes(2);
  if (!attributes) return false;
  HANDLE jobs[] = {job.get()};
  std::array<HANDLE, 3> inherited{
      stdin_read.get(), stdout_write.get(), stderr_write.get()};
  if (!UpdateProcThreadAttribute(attributes.get(), 0,
                                 PROC_THREAD_ATTRIBUTE_JOB_LIST, jobs,
                                 sizeof(jobs), nullptr, nullptr) ||
      !UpdateProcThreadAttribute(
          attributes.get(), 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
          inherited.data(), sizeof(HANDLE) * inherited.size(), nullptr,
          nullptr)) {
    return false;
  }

  failure_stage = 5;
  std::vector<wchar_t> environment;
  if (!safe_user_environment(restricted_user_token, environment)) {
    return false;
  }
  std::string model(request.model);
  const std::wstring wide_model(model.begin(), model.end());
  const std::wstring reasoning = runtime_reasoning(request.reasoning);
  const std::wstring web_search =
      (request.flags & 1u) != 0 ? L"live" : L"disabled";
  SecureZeroMemory(model.data(), model.size());
  std::wstring command =
      L"\"" + executable +
      L"\" exec --json --ephemeral --color never --sandbox read-only"
      L" --ignore-user-config --ignore-rules --skip-git-repo-check"
      L" --model " + wide_model +
      L" -c approval_policy=\"never\""
      L" -c model_reasoning_effort=\"" + reasoning +
      L"\" -c web_search=\"" + web_search + L"\" -";
  std::vector<wchar_t> mutable_command(command.begin(), command.end());
  mutable_command.push_back(L'\0');
  SecureZeroMemory(command.data(), command.size() * sizeof(wchar_t));

  STARTUPINFOEXW startup{};
  startup.StartupInfo.cb = sizeof(startup);
  startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
  startup.StartupInfo.hStdInput = stdin_read.get();
  startup.StartupInfo.hStdOutput = stdout_write.get();
  startup.StartupInfo.hStdError = stderr_write.get();
  startup.lpAttributeList = attributes.get();
  PROCESS_INFORMATION child{};
  const DWORD flags = CREATE_SUSPENDED | CREATE_UNICODE_ENVIRONMENT |
                      CREATE_NO_WINDOW | EXTENDED_STARTUPINFO_PRESENT;
  failure_stage = 6;
  const BOOL created = CreateProcessAsUserW(
      restricted_user_token, executable.c_str(), mutable_command.data(),
      nullptr, nullptr, TRUE, flags, environment.data(), workspace.c_str(),
      &startup.StartupInfo, &child);
  const DWORD creation_error = created ? 0 : GetLastError();
  SecureZeroMemory(mutable_command.data(),
                   mutable_command.size() * sizeof(wchar_t));
  SecureZeroMemory(environment.data(),
                   environment.size() * sizeof(wchar_t));
  SecureZeroMemory(workspace_bytes.data(), workspace_bytes.size());
  workspace_bytes.clear();
  if (!created) {
    failure_win32 = creation_error;
    return false;
  }

  failure_stage = 7;
  unique_handle child_process(child.hProcess);
  unique_handle child_thread(child.hThread);
  stdin_read.reset();
  stdout_write.reset();
  stderr_write.reset();
  std::uint64_t child_creation_time = 0;
  if (child.dwProcessId == 0 ||
      !process_creation_time(child_process.get(), child_creation_time)) {
    failure_win32 = GetLastError();
    TerminateJobObject(job.get(), kRuntimeCancelExitCode);
    return false;
  }
  std::mutex write_mutex;
  std::atomic_bool channel_alive{true};
  const DWORD child_process_id = child.dwProcessId;
  std::array<std::uint8_t, 32> controller_id{};
  std::array<std::uint8_t, 32> arm_nonce{};
  std::array<std::uint8_t, 80> start_payload{};
  if (!secure_random(controller_id.data(), controller_id.size()) ||
      !secure_random(arm_nonce.data(), arm_nonce.size())) {
    TerminateJobObject(job.get(), kRuntimeCancelExitCode);
    return false;
  }
  std::memcpy(start_payload.data(), &child_process_id,
              sizeof(child_process_id));
  std::memcpy(start_payload.data() + 8, &child_creation_time,
              sizeof(child_creation_time));
  std::memcpy(start_payload.data() + 16, controller_id.data(),
              controller_id.size());
  std::memcpy(start_payload.data() + 48, arm_nonce.data(),
              arm_nonce.size());
  if (!write_runtime_frame(
          pipe, write_mutex, request, static_cast<std::uint8_t>(9), 0,
          start_payload.data(),
          static_cast<std::uint32_t>(start_payload.size()))) {
    SecureZeroMemory(start_payload.data(), start_payload.size());
    TerminateJobObject(job.get(), kRuntimeCancelExitCode);
    wait_for_job_empty(job.get());
    SecureZeroMemory(controller_id.data(), controller_id.size());
    SecureZeroMemory(arm_nonce.data(), arm_nonce.size());
    return false;
  }
  SecureZeroMemory(start_payload.data(), start_payload.size());

  failure_stage = 9;
  bool terminated_by_broker = false;
  const runtime_activation activation =
      read_runtime_activation(pipe, request, arm_nonce);
  SecureZeroMemory(arm_nonce.data(), arm_nonce.size());
  if (activation != runtime_activation::resume) {
    terminated_by_broker = true;
    if (activation == runtime_activation::invalid) {
      channel_alive.store(false);
    }
  }
  bool started = false;
  if (activation == runtime_activation::resume) {
    if (ResumeThread(child_thread.get()) != static_cast<DWORD>(-1)) {
      started = true;
      child_thread.reset();
    } else {
      failure_win32 = GetLastError();
      channel_alive.store(false);
      terminated_by_broker = true;
      TerminateJobObject(job.get(), kRuntimeCancelExitCode);
    }
  } else {
    TerminateJobObject(job.get(), kRuntimeCancelExitCode);
  }
  failure_stage = 10;
  if (started &&
      !write_runtime_frame(
          pipe, write_mutex, request, static_cast<std::uint8_t>(12), 0,
          controller_id.data(),
          static_cast<std::uint32_t>(controller_id.size()))) {
    started = false;
    channel_alive.store(false);
    terminated_by_broker = true;
    TerminateJobObject(job.get(), kRuntimeCancelExitCode);
  }
  std::thread stdout_thread(pump_runtime_output, stdout_read.get(), pipe,
                            std::ref(write_mutex), std::cref(request),
                            static_cast<std::uint8_t>(4),
                            static_cast<std::uint8_t>(5),
                            std::ref(channel_alive));
  std::thread stderr_thread(pump_runtime_output, stderr_read.get(), pipe,
                            std::ref(write_mutex), std::cref(request),
                            static_cast<std::uint8_t>(6),
                            static_cast<std::uint8_t>(7),
                            std::ref(channel_alive));
  DWORD written = 0;
  failure_stage = 11;
  const bool prompt_written =
      started && prompt.size() <= (std::numeric_limits<DWORD>::max)() &&
      WriteFile(stdin_write.get(), prompt.data(),
                static_cast<DWORD>(prompt.size()), &written, nullptr) &&
      written == prompt.size();
  SecureZeroMemory(prompt.data(), prompt.size());
  prompt.clear();
  stdin_write.reset();
  if (!prompt_written) {
    terminated_by_broker = true;
    if (activation != runtime_activation::cancel) {
      channel_alive.store(false);
    }
    TerminateJobObject(job.get(), kRuntimeCancelExitCode);
  }

  const ULONGLONG deadline = GetTickCount64() + kRuntimeTimeoutMs;
  while (!terminated_by_broker &&
         WaitForSingleObject(child_process.get(), 50) == WAIT_TIMEOUT) {
    DWORD available = 0;
    if (!channel_alive.load() ||
        !PeekNamedPipe(pipe, nullptr, 0, nullptr, &available, nullptr) ||
        GetTickCount64() >= deadline ||
        (g_stop_event &&
         WaitForSingleObject(g_stop_event.get(), 0) == WAIT_OBJECT_0)) {
      terminated_by_broker = true;
      channel_alive.store(false);
      TerminateJobObject(job.get(), kRuntimeCancelExitCode);
      break;
    }
    if (available >= kRuntimeDataHeaderBytes) {
      terminated_by_broker = true;
      if (!read_runtime_cancel(pipe, request)) channel_alive.store(false);
      TerminateJobObject(job.get(), kRuntimeCancelExitCode);
      break;
    }
  }
  WaitForSingleObject(child_process.get(), kIoTimeoutMs);
  DWORD exit_code = kRuntimeCancelExitCode;
  GetExitCodeProcess(child_process.get(), &exit_code);
  stdout_thread.join();
  stderr_thread.join();
  const bool empty = wait_for_job_empty(job.get());
  if (!empty) {
    terminated_by_broker = true;
    TerminateJobObject(job.get(), kRuntimeCancelExitCode);
    wait_for_job_empty(job.get());
  }
  if (!channel_alive.load()) {
    SecureZeroMemory(controller_id.data(), controller_id.size());
    return false;
  }
  std::array<std::uint8_t, 8> exit_payload{};
  std::memcpy(exit_payload.data(), &exit_code, sizeof(exit_code));
  const std::uint32_t terminated = terminated_by_broker ? 1u : 0u;
  std::memcpy(exit_payload.data() + 4, &terminated, sizeof(terminated));
  const bool exit_written =
      write_runtime_frame(pipe, write_mutex, request, 8, 0,
                          exit_payload.data(),
                          static_cast<std::uint32_t>(exit_payload.size()));
  SecureZeroMemory(exit_payload.data(), exit_payload.size());
  if (!exit_written) {
    SecureZeroMemory(controller_id.data(), controller_id.size());
    failure_stage = 12;
    return false;
  }
  const bool exit_acknowledged =
      read_runtime_exit_ack(pipe, request, controller_id);
  if (!exit_acknowledged) failure_win32 = GetLastError();
  SecureZeroMemory(controller_id.data(), controller_id.size());
  failure_stage = exit_acknowledged ? 0 : 13;
  return exit_acknowledged;
}

bool apply_terminal_command(
    HANDLE pipe, const TerminalLaunchRequest& request,
    HANDLE conpty_input, HPCON conpty,
    std::uint32_t& input_sequence,
    std::uint32_t& resize_sequence,
    std::uint32_t& signal_sequence,
    bool& terminate_requested) {
  std::array<std::uint8_t, kTerminalDataHeaderBytes> header{};
  if (!read_exact(pipe, header.data(),
                  static_cast<DWORD>(header.size()))) {
    SecureZeroMemory(header.data(), header.size());
    return false;
  }
  const std::uint8_t kind = header[5];
  const std::uint32_t sequence =
      read_big_endian_u32(header.data() + 8);
  const std::uint32_t payload_bytes =
      read_big_endian_u32(header.data() + 12);
  const bool common =
      std::memcmp(header.data(), "ARTM", 4) == 0 &&
      header[4] == 1 && header[6] == 0 && header[7] == 0 &&
      payload_bytes <= kMaximumTerminalFrameBytes &&
      equal_capability(header.data() + 16,
                       request.launch_binding_hash, 32);
  SecureZeroMemory(header.data(), header.size());
  if (!common) return false;
  std::vector<std::uint8_t> payload(payload_bytes);
  if (payload_bytes != 0 &&
      !read_exact(pipe, payload.data(), payload_bytes)) {
    SecureZeroMemory(payload.data(), payload.size());
    return false;
  }
  bool accepted = false;
  if (kind == 3 && sequence == input_sequence &&
      payload_bytes > 0) {
    DWORD total = 0;
    while (total < payload_bytes) {
      DWORD written = 0;
      if (!WriteFile(conpty_input, payload.data() + total,
                     payload_bytes - total, &written, nullptr) ||
          written == 0) {
        break;
      }
      total += written;
    }
    accepted = total == payload_bytes;
    if (accepted) ++input_sequence;
  } else if (kind == 4 && sequence == resize_sequence &&
             payload_bytes == 8) {
    std::uint32_t columns = 0;
    std::uint32_t rows = 0;
    std::memcpy(&columns, payload.data(), sizeof(columns));
    std::memcpy(&rows, payload.data() + 4, sizeof(rows));
    if (columns >= 20 && columns <= 500 &&
        rows >= 5 && rows <= 200) {
      const COORD size{static_cast<SHORT>(columns),
                       static_cast<SHORT>(rows)};
      accepted = SUCCEEDED(ResizePseudoConsole(conpty, size));
      if (accepted) ++resize_sequence;
    }
  } else if (kind == 5 && sequence == signal_sequence &&
             payload_bytes == 4) {
    std::uint32_t signal = 0;
    std::memcpy(&signal, payload.data(), sizeof(signal));
    const std::uint8_t control =
        signal == 3 ? static_cast<std::uint8_t>(0x1a)
                    : static_cast<std::uint8_t>(0x03);
    DWORD written = 0;
    accepted = signal >= 1 && signal <= 3 &&
               WriteFile(conpty_input, &control, 1, &written, nullptr) &&
               written == 1;
    if (accepted) ++signal_sequence;
  } else if (kind == 6 && sequence == 0 &&
             payload_bytes == 0 && !terminate_requested) {
    terminate_requested = true;
    accepted = true;
  }
  SecureZeroMemory(payload.data(), payload.size());
  return accepted;
}

bool execute_terminal_runtime(
    HANDLE pipe, HANDLE restricted_user_token,
    const TerminalLaunchRequest& request,
    std::vector<std::uint8_t>& workspace_bytes,
    std::vector<std::uint8_t>& relative_cwd_bytes,
    std::uint32_t& failure_stage, DWORD& failure_win32) {
  failure_stage = 101;
  failure_win32 = 0;
  std::wstring workspace;
  std::wstring cwd;
  std::wstring executable;
  if (!canonical_workspace(workspace_bytes, workspace) ||
      !safe_terminal_cwd(workspace, relative_cwd_bytes, cwd) ||
      !fixed_powershell_executable(executable)) {
    return false;
  }
  SecureZeroMemory(workspace_bytes.data(), workspace_bytes.size());
  workspace_bytes.clear();
  SecureZeroMemory(relative_cwd_bytes.data(),
                   relative_cwd_bytes.size());
  relative_cwd_bytes.clear();

  failure_stage = 102;
  SECURITY_ATTRIBUTES inheritable{
      sizeof(SECURITY_ATTRIBUTES), nullptr, TRUE};
  HANDLE input_read_raw = nullptr;
  HANDLE input_write_raw = nullptr;
  HANDLE output_read_raw = nullptr;
  HANDLE output_write_raw = nullptr;
  if (!CreatePipe(&input_read_raw, &input_write_raw,
                  &inheritable, 0) ||
      !CreatePipe(&output_read_raw, &output_write_raw,
                  &inheritable, 0)) {
    if (input_read_raw) CloseHandle(input_read_raw);
    if (input_write_raw) CloseHandle(input_write_raw);
    if (output_read_raw) CloseHandle(output_read_raw);
    if (output_write_raw) CloseHandle(output_write_raw);
    failure_win32 = GetLastError();
    return false;
  }
  unique_handle input_read(input_read_raw);
  unique_handle input_write(input_write_raw);
  unique_handle output_read(output_read_raw);
  unique_handle output_write(output_write_raw);
  if (!SetHandleInformation(input_write.get(),
                            HANDLE_FLAG_INHERIT, 0) ||
      !SetHandleInformation(output_read.get(),
                            HANDLE_FLAG_INHERIT, 0)) {
    failure_win32 = GetLastError();
    return false;
  }

  failure_stage = 103;
  pseudo_console conpty;
  const COORD initial_size{
      static_cast<SHORT>(request.columns),
      static_cast<SHORT>(request.rows)};
  const HRESULT conpty_result =
      CreatePseudoConsole(initial_size, input_read.get(),
                          output_write.get(), 0, conpty.address());
  if (FAILED(conpty_result)) {
    failure_win32 = HRESULT_CODE(conpty_result);
    return false;
  }
  input_read.reset();
  output_write.reset();

  failure_stage = 104;
  unique_handle job;
  attribute_list attributes(2);
  if (!create_kill_on_close_job(job) || !attributes) {
    failure_win32 = GetLastError();
    return false;
  }
  HPCON conpty_value = conpty.get();
  HANDLE job_value = job.get();
  if (!UpdateProcThreadAttribute(
          attributes.get(), 0,
          PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE, conpty_value,
          sizeof(conpty_value), nullptr, nullptr) ||
      !UpdateProcThreadAttribute(
          attributes.get(), 0, PROC_THREAD_ATTRIBUTE_JOB_LIST,
          &job_value, sizeof(job_value), nullptr, nullptr)) {
    failure_win32 = GetLastError();
    return false;
  }

  failure_stage = 105;
  std::vector<wchar_t> environment;
  if (!safe_user_environment(restricted_user_token, environment)) {
    failure_win32 = GetLastError();
    return false;
  }
  std::wstring command =
      L"\"" + executable + L"\" -NoLogo -NoProfile -NoExit";
  std::vector<wchar_t> mutable_command(command.begin(), command.end());
  mutable_command.push_back(L'\0');
  SecureZeroMemory(command.data(),
                   command.size() * sizeof(wchar_t));
  STARTUPINFOEXW startup{};
  startup.StartupInfo.cb = sizeof(startup);
  startup.lpAttributeList = attributes.get();
  PROCESS_INFORMATION child{};
  const DWORD process_flags =
      CREATE_SUSPENDED | CREATE_UNICODE_ENVIRONMENT |
      EXTENDED_STARTUPINFO_PRESENT;
  const BOOL created = CreateProcessAsUserW(
      restricted_user_token, executable.c_str(),
      mutable_command.data(), nullptr, nullptr, FALSE, process_flags,
      environment.data(), cwd.c_str(), &startup.StartupInfo, &child);
  const DWORD creation_error = created ? 0 : GetLastError();
  SecureZeroMemory(mutable_command.data(),
                   mutable_command.size() * sizeof(wchar_t));
  SecureZeroMemory(environment.data(),
                   environment.size() * sizeof(wchar_t));
  if (!created) {
    failure_win32 = creation_error;
    return false;
  }

  failure_stage = 106;
  unique_handle child_process(child.hProcess);
  unique_handle child_thread(child.hThread);
  std::uint64_t child_creation_time = 0;
  BOOL assigned = FALSE;
  if (child.dwProcessId == 0 ||
      !process_creation_time(child_process.get(),
                             child_creation_time) ||
      !IsProcessInJob(child_process.get(), job.get(), &assigned) ||
      !assigned) {
    failure_win32 = GetLastError();
    TerminateJobObject(job.get(), kTerminalTerminateExitCode);
    return false;
  }

  std::mutex write_mutex;
  std::atomic_bool channel_alive{true};
  std::array<std::uint8_t, 32> controller_id{};
  std::array<std::uint8_t, 32> arm_nonce{};
  std::array<std::uint8_t, 80> start_payload{};
  if (!secure_random(controller_id.data(), controller_id.size()) ||
      !secure_random(arm_nonce.data(), arm_nonce.size())) {
    TerminateJobObject(job.get(), kTerminalTerminateExitCode);
    return false;
  }
  std::memcpy(start_payload.data(), &child.dwProcessId,
              sizeof(child.dwProcessId));
  std::memcpy(start_payload.data() + 8, &child_creation_time,
              sizeof(child_creation_time));
  std::memcpy(start_payload.data() + 16, controller_id.data(),
              controller_id.size());
  std::memcpy(start_payload.data() + 48, arm_nonce.data(),
              arm_nonce.size());
  if (!write_terminal_frame(
          pipe, write_mutex, request, 10, 0,
          start_payload.data(),
          static_cast<std::uint32_t>(start_payload.size()))) {
    SecureZeroMemory(start_payload.data(), start_payload.size());
    SecureZeroMemory(controller_id.data(), controller_id.size());
    SecureZeroMemory(arm_nonce.data(), arm_nonce.size());
    TerminateJobObject(job.get(), kTerminalTerminateExitCode);
    return false;
  }
  SecureZeroMemory(start_payload.data(), start_payload.size());

  failure_stage = 107;
  bool terminated_by_broker = false;
  const terminal_activation activation =
      read_terminal_activation(pipe, request, arm_nonce);
  SecureZeroMemory(arm_nonce.data(), arm_nonce.size());
  if (activation != terminal_activation::resume) {
    terminated_by_broker = true;
    if (activation == terminal_activation::invalid) {
      channel_alive.store(false);
    }
    TerminateJobObject(job.get(), kTerminalTerminateExitCode);
  } else if (ResumeThread(child_thread.get()) ==
             static_cast<DWORD>(-1)) {
    failure_win32 = GetLastError();
    terminated_by_broker = true;
    channel_alive.store(false);
    TerminateJobObject(job.get(), kTerminalTerminateExitCode);
  } else {
    child_thread.reset();
  }
  if (!terminated_by_broker &&
      !write_terminal_frame(
          pipe, write_mutex, request, 11, 0,
          controller_id.data(),
          static_cast<std::uint32_t>(controller_id.size()))) {
    channel_alive.store(false);
    terminated_by_broker = true;
    TerminateJobObject(job.get(), kTerminalTerminateExitCode);
  }

  std::thread output_thread(
      pump_terminal_output, output_read.get(), pipe,
      std::ref(write_mutex), std::cref(request),
      std::ref(channel_alive));
  std::uint32_t input_sequence = 0;
  std::uint32_t resize_sequence = 0;
  std::uint32_t signal_sequence = 0;
  bool terminate_requested = false;
  failure_stage = 108;
  while (!terminated_by_broker &&
         WaitForSingleObject(child_process.get(), 50) ==
             WAIT_TIMEOUT) {
    DWORD available = 0;
    if (!channel_alive.load() ||
        !PeekNamedPipe(pipe, nullptr, 0, nullptr, &available,
                       nullptr) ||
        (g_stop_event &&
         WaitForSingleObject(g_stop_event.get(), 0) ==
             WAIT_OBJECT_0)) {
      channel_alive.store(false);
      terminated_by_broker = true;
      TerminateJobObject(job.get(), kTerminalTerminateExitCode);
      break;
    }
    if (available >= kTerminalDataHeaderBytes) {
      if (!apply_terminal_command(
              pipe, request, input_write.get(), conpty.get(),
              input_sequence, resize_sequence, signal_sequence,
              terminate_requested)) {
        channel_alive.store(false);
        terminated_by_broker = true;
        TerminateJobObject(job.get(), kTerminalTerminateExitCode);
        break;
      }
      if (terminate_requested) {
        terminated_by_broker = true;
        TerminateJobObject(job.get(), kTerminalTerminateExitCode);
        break;
      }
    }
  }
  WaitForSingleObject(child_process.get(), kIoTimeoutMs);
  DWORD exit_code = kTerminalTerminateExitCode;
  GetExitCodeProcess(child_process.get(), &exit_code);
  std::uint32_t active = 0;
  if (!job_active_process_count(job.get(), active) || active != 0) {
    TerminateJobObject(job.get(), kTerminalTerminateExitCode);
  }
  input_write.reset();
  conpty.reset();
  output_thread.join();
  if (!wait_for_job_empty(job.get())) {
    channel_alive.store(false);
    TerminateJobObject(job.get(), kTerminalTerminateExitCode);
    wait_for_job_empty(job.get());
  }
  if (!channel_alive.load()) {
    SecureZeroMemory(controller_id.data(), controller_id.size());
    return false;
  }
  std::array<std::uint8_t, 48> exit_payload{};
  std::memcpy(exit_payload.data(), &exit_code, sizeof(exit_code));
  const std::uint32_t exit_flags =
      terminated_by_broker ? 1u : 0u;
  const std::uint32_t active_processes = 0;
  std::memcpy(exit_payload.data() + 4, &exit_flags,
              sizeof(exit_flags));
  std::memcpy(exit_payload.data() + 8, &active_processes,
              sizeof(active_processes));
  std::memcpy(exit_payload.data() + 16, controller_id.data(),
              controller_id.size());
  const bool exit_written =
      write_terminal_frame(
          pipe, write_mutex, request, 13, 0,
          exit_payload.data(),
          static_cast<std::uint32_t>(exit_payload.size()));
  SecureZeroMemory(exit_payload.data(), exit_payload.size());
  if (!exit_written) {
    SecureZeroMemory(controller_id.data(), controller_id.size());
    failure_stage = 109;
    return false;
  }
  const bool acknowledged =
      read_terminal_exit_ack(pipe, request, controller_id);
  SecureZeroMemory(controller_id.data(), controller_id.size());
  failure_stage = acknowledged ? 0 : 110;
  if (!acknowledged) failure_win32 = GetLastError();
  return acknowledged;
}

controller_operation operation_for_request(
    const std::array<std::uint8_t, kProbeRequest.size()>& request,
    bool& known) {
  known = true;
  if (request == kPrepareSyntheticRequest) {
    return controller_operation::prepare;
  }
  if (request == kResumeSyntheticRequest) {
    return controller_operation::resume;
  }
  if (request == kTerminateSyntheticRequest) {
    return controller_operation::terminate;
  }
  if (request == kQuerySyntheticRequest) {
    return controller_operation::query;
  }
  known = false;
  return controller_operation::query;
}

void prune_empty_controllers_for_capacity() {
  if (g_synthetic_controllers.size() < kMaximumSyntheticControllers) return;
  g_synthetic_controllers.erase(
      std::remove_if(
          g_synthetic_controllers.begin(), g_synthetic_controllers.end(),
          [](const synthetic_controller& controller) {
            return controller.state == controller_state::empty;
          }),
      g_synthetic_controllers.end());
}

ControllerReceipt handle_prepare(std::uint32_t flags, DWORD client_process_id,
                                 std::uint64_t broker_creation_time,
                                 std::uint64_t client_creation_time) {
  prune_empty_controllers_for_capacity();
  if (g_synthetic_controllers.size() >= kMaximumSyntheticControllers) {
    return controller_receipt(
        controller_operation::prepare, controller_status::capacity, flags,
        client_process_id, broker_creation_time, client_creation_time, nullptr);
  }
  synthetic_controller controller;
  if (!prepare_synthetic_controller(controller)) {
    return controller_receipt(
        controller_operation::prepare, controller_status::process_failure,
        flags, client_process_id, broker_creation_time, client_creation_time,
        nullptr, 20);
  }
  controller.owner_client_process_id = client_process_id;
  controller.owner_client_creation_time = client_creation_time;
  controller.last_heartbeat_tick = GetTickCount64();
  g_synthetic_controllers.push_back(std::move(controller));
  return controller_receipt(
      controller_operation::prepare, controller_status::ok, flags,
      client_process_id, broker_creation_time, client_creation_time,
      &g_synthetic_controllers.back());
}

ControllerReceipt handle_controller_command(
    controller_operation operation, const ControllerCommandRequest& request,
    std::uint32_t flags, DWORD client_process_id,
    std::uint64_t broker_creation_time,
    std::uint64_t client_creation_time) {
  if (!request_reserved_zero(request)) {
    return controller_receipt(
        operation, controller_status::invalid_request, flags, client_process_id,
        broker_creation_time, client_creation_time, nullptr, 30);
  }
  synthetic_controller* controller = find_controller(request.controller_id);
  if (controller == nullptr) {
    return controller_receipt(
        operation, controller_status::not_found, flags, client_process_id,
        broker_creation_time, client_creation_time, nullptr, 31);
  }
  if (controller->owner_client_process_id != client_process_id ||
      controller->owner_client_creation_time != client_creation_time) {
    return controller_receipt(
        operation, controller_status::conflict, flags, client_process_id,
        broker_creation_time, client_creation_time, controller, 40);
  }
  if (operation == controller_operation::query) {
    std::array<std::uint8_t, 32> zero_nonce{};
    if (request.expected_controller_version != controller->version ||
        !equal_capability(request.arm_nonce, zero_nonce.data(),
                          zero_nonce.size())) {
      return controller_receipt(
          operation, controller_status::conflict, flags, client_process_id,
          broker_creation_time, client_creation_time, controller, 32);
    }
    controller->last_heartbeat_tick = GetTickCount64();
    return controller_receipt(
        operation, controller_status::ok, flags, client_process_id,
        broker_creation_time, client_creation_time, controller);
  }
  if (operation == controller_operation::resume) {
    if (controller->state != controller_state::armed_suspended ||
        request.expected_controller_version != controller->version ||
        !equal_capability(request.arm_nonce, controller->arm_nonce.data(),
                          controller->arm_nonce.size())) {
      return controller_receipt(
          operation, controller_status::conflict, flags, client_process_id,
          broker_creation_time, client_creation_time, controller, 33);
    }
    if (ResumeThread(controller->thread.get()) == static_cast<DWORD>(-1)) {
      return controller_receipt(
          operation, controller_status::process_failure, flags,
          client_process_id, broker_creation_time, client_creation_time,
          controller, 34);
    }
    controller->thread.reset();
    SecureZeroMemory(controller->arm_nonce.data(),
                     controller->arm_nonce.size());
    controller->state = controller_state::running;
    ++controller->version;
    controller->last_heartbeat_tick = GetTickCount64();
    return controller_receipt(
        operation, controller_status::ok, flags, client_process_id,
        broker_creation_time, client_creation_time, controller);
  }
  if (operation == controller_operation::terminate) {
    std::array<std::uint8_t, 32> zero_nonce{};
    if (!equal_capability(request.arm_nonce, zero_nonce.data(),
                          zero_nonce.size())) {
      return controller_receipt(
          operation, controller_status::invalid_request, flags,
          client_process_id, broker_creation_time, client_creation_time,
          controller, 35);
    }
    if (controller->state == controller_state::empty &&
        (request.expected_controller_version == controller->version ||
         request.expected_controller_version + 2 == controller->version)) {
      return controller_receipt(
          operation, controller_status::ok, flags, client_process_id,
          broker_creation_time, client_creation_time, controller);
    }
    if ((controller->state != controller_state::armed_suspended &&
         controller->state != controller_state::running) ||
        request.expected_controller_version != controller->version) {
      return controller_receipt(
          operation, controller_status::conflict, flags, client_process_id,
          broker_creation_time, client_creation_time, controller, 36);
    }
    std::array<std::uint8_t, 32> empty_proof{};
    if (!secure_random(empty_proof.data(), empty_proof.size())) {
      return controller_receipt(
          operation, controller_status::process_failure, flags,
          client_process_id, broker_creation_time, client_creation_time,
          controller, 37);
    }
    controller->state = controller_state::terminating;
    ++controller->version;
    if (!TerminateJobObject(controller->job.get(), kSyntheticExitCode) ||
        !wait_for_job_empty(controller->job.get())) {
      SecureZeroMemory(empty_proof.data(), empty_proof.size());
      return controller_receipt(
          operation, controller_status::process_failure, flags,
          client_process_id, broker_creation_time, client_creation_time,
          controller, 38);
    }
    controller->thread.reset();
    controller->process.reset();
    SecureZeroMemory(controller->arm_nonce.data(),
                     controller->arm_nonce.size());
    controller->empty_proof = empty_proof;
    SecureZeroMemory(empty_proof.data(), empty_proof.size());
    controller->state = controller_state::empty;
    ++controller->version;
    return controller_receipt(
        operation, controller_status::ok, flags, client_process_id,
        broker_creation_time, client_creation_time, controller);
  }
  return controller_receipt(
      operation, controller_status::invalid_request, flags, client_process_id,
      broker_creation_time, client_creation_time, controller, 39);
}

bool force_synthetic_controller_empty(synthetic_controller& controller) {
  if (controller.state == controller_state::empty) return true;
  std::array<std::uint8_t, 32> empty_proof{};
  if (!secure_random(empty_proof.data(), empty_proof.size())) return false;
  if (controller.state != controller_state::terminating) {
    controller.state = controller_state::terminating;
    ++controller.version;
  }
  if (!TerminateJobObject(controller.job.get(), kSyntheticExitCode) ||
      !wait_for_job_empty(controller.job.get())) {
    SecureZeroMemory(empty_proof.data(), empty_proof.size());
    return false;
  }
  controller.thread.reset();
  controller.process.reset();
  SecureZeroMemory(controller.arm_nonce.data(),
                   controller.arm_nonce.size());
  controller.empty_proof = empty_proof;
  SecureZeroMemory(empty_proof.data(), empty_proof.size());
  controller.state = controller_state::empty;
  ++controller.version;
  return true;
}

void expire_abandoned_synthetic_controllers() {
  std::scoped_lock lock(g_synthetic_controllers_mutex);
  const ULONGLONG now = GetTickCount64();
  for (auto& controller : g_synthetic_controllers) {
    if (controller.state != controller_state::empty &&
        controller.last_heartbeat_tick != 0 &&
        now - controller.last_heartbeat_tick >
            kSyntheticHeartbeatTimeoutMs) {
      force_synthetic_controller_empty(controller);
    }
  }
}

bool serve_one(HANDLE pipe) {
  // Read only the fixed, non-sensitive handshake before authentication so a
  // denied receipt cannot race the client write. No runtime/control payload is
  // accepted until the OS identity checks below succeed.
  std::array<std::uint8_t, kProbeRequest.size()> request{};
  if (!read_exact(pipe, request.data(), static_cast<DWORD>(request.size()))) {
    report_runtime_failure(80, GetLastError());
    SecureZeroMemory(request.data(), request.size());
    return false;
  }
  const bool probe = request == kProbeRequest;
  const bool runtime = request == kRunCodexRequest;
  const bool terminal = request == kRunTerminalRequest;
  const bool mcp = request == kRunMcpRequest;
  bool known_controller_operation = false;
  const controller_operation operation =
      operation_for_request(request, known_controller_operation);
  if (!probe && !runtime && !terminal && !mcp &&
      !known_controller_operation) {
    report_runtime_failure(81, 0);
    SecureZeroMemory(request.data(), request.size());
    return false;
  }
  DWORD client_process_id = 0;
  std::uint64_t client_creation_time = 0;
  std::uint32_t verified_flags =
      kFlagExplicitDacl | kFlagRemoteRejected | kFlagRestrictedServiceSid;
  std::uint32_t failure_stage = 0;
  unique_handle restricted_client_token;
  bool authenticated = authenticate_client(
      pipe, g_expected_host_sid, client_process_id, client_creation_time,
      verified_flags, failure_stage, &restricted_client_token);
  if (authenticated && restricted_client_token) {
    verified_flags |= kFlagRestrictedClientToken;
    std::uint32_t user_launch_failure_stage = 0;
    if (verify_restricted_user_launch(
            restricted_client_token.get(),
            user_launch_failure_stage)) {
      verified_flags |= kFlagRestrictedClientLaunch;
    } else {
      authenticated = false;
      failure_stage = 70 + user_launch_failure_stage;
    }
  }
  std::uint64_t broker_creation_time = 0;
  if (!process_creation_time(GetCurrentProcess(), broker_creation_time)) {
    SecureZeroMemory(request.data(), request.size());
    return false;
  }
  if (!authenticated) {
    if (runtime || terminal || mcp) {
      report_runtime_failure(82, failure_stage);
    }
    SecureZeroMemory(request.data(), request.size());
    if (runtime || terminal || mcp) return false;
    if (probe) {
      ProbeReceipt denied = probe_receipt(
          verified_flags, GetCurrentProcessId(), client_process_id,
          broker_creation_time, client_creation_time, failure_stage);
      const bool written =
          write_exact(pipe, &denied, static_cast<DWORD>(sizeof(denied)));
      SecureZeroMemory(&denied, sizeof(denied));
      return written;
    }
    ControllerReceipt denied = controller_receipt(
        operation, controller_status::authentication_failed, verified_flags,
        client_process_id, broker_creation_time, client_creation_time, nullptr,
        failure_stage);
    const bool written =
        write_exact(pipe, &denied, static_cast<DWORD>(sizeof(denied)));
    SecureZeroMemory(&denied, sizeof(denied));
    return written;
  }
  if (probe) {
    SecureZeroMemory(request.data(), request.size());
    ProbeReceipt receipt = probe_receipt(
        verified_flags, GetCurrentProcessId(), client_process_id,
        broker_creation_time, client_creation_time, 0);
    const bool written =
        write_exact(pipe, &receipt, static_cast<DWORD>(sizeof(receipt)));
    SecureZeroMemory(&receipt, sizeof(receipt));
    return written;
  }
  if (runtime) {
    SecureZeroMemory(request.data(), request.size());
    RuntimeLaunchRequest launch{};
    std::vector<std::uint8_t> workspace;
    std::vector<std::uint8_t> prompt;
    std::string bundle_id;
    std::string model;
    std::uint32_t runtime_failure_stage = 90;
    DWORD runtime_failure_win32 = 0;
    bool launch_valid = false;
    bool binding_available = false;
    bool accepted = false;
    if (read_exact(pipe, &launch,
                   static_cast<DWORD>(sizeof(launch)))) {
      binding_available =
          std::memcmp(launch.magic, "ARIRUN2\0", sizeof(launch.magic)) == 0 &&
          launch.version == 2 &&
          !bytes_zero(launch.launch_binding_hash, 32);
      runtime_failure_stage = 91;
      launch_valid = runtime_request_valid(launch, bundle_id, model);
      if (launch_valid) {
        runtime_failure_stage = 92;
        if (read_runtime_input(pipe, launch, workspace, prompt)) {
          accepted = execute_codex_runtime(
              pipe, restricted_client_token.get(), launch, bundle_id,
              workspace, prompt, runtime_failure_stage,
              runtime_failure_win32);
        }
      }
    }
    if (!accepted && binding_available) {
      std::array<std::uint8_t, 8> failure_payload{};
      std::memcpy(failure_payload.data(), &runtime_failure_stage,
                  sizeof(runtime_failure_stage));
      std::memcpy(failure_payload.data() + 4, &runtime_failure_win32,
                  sizeof(runtime_failure_win32));
      std::mutex failure_write_mutex;
      write_runtime_frame(
          pipe, failure_write_mutex, launch, static_cast<std::uint8_t>(13), 0,
          failure_payload.data(),
          static_cast<std::uint32_t>(failure_payload.size()));
      SecureZeroMemory(failure_payload.data(), failure_payload.size());
    }
    if (!accepted) {
      report_runtime_failure(runtime_failure_stage,
                             runtime_failure_win32);
    }
    SecureZeroMemory(workspace.data(), workspace.size());
    SecureZeroMemory(prompt.data(), prompt.size());
    SecureZeroMemory(bundle_id.data(), bundle_id.size());
    SecureZeroMemory(model.data(), model.size());
    SecureZeroMemory(&launch, sizeof(launch));
    return accepted;
  }
  if (mcp) {
    SecureZeroMemory(request.data(), request.size());
    McpLaunchRequest launch{};
    std::vector<std::uint8_t> workspace;
    std::vector<mcp_credential> credentials;
    std::string bundle_id;
    std::uint32_t mcp_failure_stage = 120;
    DWORD mcp_failure_win32 = 0;
    bool binding_available = false;
    bool accepted = false;
    if (read_exact(pipe, &launch, static_cast<DWORD>(sizeof(launch)))) {
      binding_available =
          std::memcmp(launch.magic, "ARIMCP1\0", sizeof(launch.magic)) == 0 &&
          launch.version == 1 &&
          !bytes_zero(launch.launch_binding_hash, 32);
      mcp_failure_stage = 121;
      if (mcp_request_valid(launch, bundle_id)) {
        mcp_failure_stage = 122;
        if (read_mcp_launch_material(pipe, launch, workspace, credentials)) {
          accepted = execute_mcp_runtime(
              pipe, restricted_client_token.get(), launch, bundle_id,
              workspace, credentials, mcp_failure_stage,
              mcp_failure_win32);
        }
      }
    }
    if (!accepted && binding_available) {
      std::array<std::uint8_t, 8> failure_payload{};
      std::memcpy(failure_payload.data(), &mcp_failure_stage,
                  sizeof(mcp_failure_stage));
      std::memcpy(failure_payload.data() + 4, &mcp_failure_win32,
                  sizeof(mcp_failure_win32));
      std::mutex failure_write_mutex;
      write_mcp_frame(pipe, failure_write_mutex, launch, 12, 0,
                      failure_payload.data(),
                      static_cast<std::uint32_t>(failure_payload.size()));
      SecureZeroMemory(failure_payload.data(), failure_payload.size());
    }
    if (!accepted) report_runtime_failure(mcp_failure_stage, mcp_failure_win32);
    SecureZeroMemory(workspace.data(), workspace.size());
    for (auto& credential : credentials) {
      SecureZeroMemory(credential.value.data(), credential.value.size());
      SecureZeroMemory(credential.slot_id.data(), credential.slot_id.size());
    }
    SecureZeroMemory(bundle_id.data(), bundle_id.size());
    SecureZeroMemory(&launch, sizeof(launch));
    return accepted;
  }
  if (terminal) {
    SecureZeroMemory(request.data(), request.size());
    TerminalLaunchRequest launch{};
    std::vector<std::uint8_t> workspace;
    std::vector<std::uint8_t> relative_cwd;
    std::string shell_profile_id;
    std::uint32_t terminal_failure_stage = 111;
    DWORD terminal_failure_win32 = 0;
    bool binding_available = false;
    bool accepted = false;
    if (read_exact(pipe, &launch,
                   static_cast<DWORD>(sizeof(launch)))) {
      binding_available =
          std::memcmp(launch.magic, "ARITRM1\0",
                      sizeof(launch.magic)) == 0 &&
          launch.version == 1 &&
          !bytes_zero(launch.launch_binding_hash, 32);
      terminal_failure_stage = 112;
      if (terminal_request_valid(launch, shell_profile_id)) {
        terminal_failure_stage = 113;
        if (read_terminal_launch_input(
                pipe, launch, workspace, relative_cwd)) {
          accepted = execute_terminal_runtime(
              pipe, restricted_client_token.get(), launch,
              workspace, relative_cwd, terminal_failure_stage,
              terminal_failure_win32);
        }
      }
    }
    if (!accepted && binding_available) {
      std::array<std::uint8_t, 8> failure_payload{};
      std::memcpy(failure_payload.data(), &terminal_failure_stage,
                  sizeof(terminal_failure_stage));
      std::memcpy(failure_payload.data() + 4,
                  &terminal_failure_win32,
                  sizeof(terminal_failure_win32));
      std::mutex failure_write_mutex;
      write_terminal_frame(
          pipe, failure_write_mutex, launch, 12, 0,
          failure_payload.data(),
          static_cast<std::uint32_t>(failure_payload.size()));
      SecureZeroMemory(failure_payload.data(),
                       failure_payload.size());
    }
    if (!accepted) {
      report_runtime_failure(terminal_failure_stage,
                             terminal_failure_win32);
    }
    SecureZeroMemory(workspace.data(), workspace.size());
    SecureZeroMemory(relative_cwd.data(), relative_cwd.size());
    SecureZeroMemory(shell_profile_id.data(),
                     shell_profile_id.size());
    SecureZeroMemory(&launch, sizeof(launch));
    return accepted;
  }
  SecureZeroMemory(request.data(), request.size());
  std::scoped_lock controller_lock(g_synthetic_controllers_mutex);
  ControllerReceipt receipt{};
  if (operation == controller_operation::prepare) {
    receipt = handle_prepare(verified_flags, client_process_id,
                             broker_creation_time, client_creation_time);
  } else {
    ControllerCommandRequest command{};
    if (!read_exact(pipe, &command, static_cast<DWORD>(sizeof(command)))) {
      SecureZeroMemory(&command, sizeof(command));
      return false;
    }
    receipt = handle_controller_command(
        operation, command, verified_flags, client_process_id,
        broker_creation_time, client_creation_time);
    SecureZeroMemory(&command, sizeof(command));
  }
  const bool written =
      write_exact(pipe, &receipt, static_cast<DWORD>(sizeof(receipt)));
  SecureZeroMemory(&receipt, sizeof(receipt));
  return written;
}

bool connect_overlapped(HANDLE pipe) {
  unique_handle event(CreateEventW(nullptr, TRUE, FALSE, nullptr));
  if (!event) return false;
  OVERLAPPED overlapped{};
  overlapped.hEvent = event.get();
  if (ConnectNamedPipe(pipe, &overlapped)) return true;
  const DWORD error = GetLastError();
  if (error == ERROR_PIPE_CONNECTED) return true;
  if (error != ERROR_IO_PENDING) return false;
  DWORD transferred = 0;
  return wait_overlapped(pipe, overlapped, kAcceptPollMs, transferred);
}

void set_service_status(DWORD state, DWORD error = NO_ERROR) {
  g_status.dwServiceType = SERVICE_WIN32_OWN_PROCESS;
  g_status.dwCurrentState = state;
  g_status.dwControlsAccepted =
      state == SERVICE_RUNNING ? SERVICE_ACCEPT_STOP | SERVICE_ACCEPT_SHUTDOWN
                               : 0;
  g_status.dwWin32ExitCode = error;
  g_status.dwCheckPoint = 0;
  g_status.dwWaitHint = 0;
  if (g_status_handle != nullptr) SetServiceStatus(g_status_handle, &g_status);
}

DWORD WINAPI service_control(DWORD control, DWORD, void*, void*) {
  if (control == SERVICE_CONTROL_STOP || control == SERVICE_CONTROL_SHUTDOWN) {
    set_service_status(SERVICE_STOP_PENDING);
    if (g_stop_event) SetEvent(g_stop_event.get());
  }
  return NO_ERROR;
}

struct connection_worker {
  unique_handle pipe;
  std::thread thread;
  std::atomic_bool done{false};
};

void prune_connection_workers(
    std::vector<std::unique_ptr<connection_worker>>& workers) {
  for (auto iterator = workers.begin(); iterator != workers.end();) {
    if ((*iterator)->done.load()) {
      if ((*iterator)->thread.joinable()) {
        (*iterator)->thread.join();
      }
      iterator = workers.erase(iterator);
    } else {
      ++iterator;
    }
  }
}

void WINAPI service_main(DWORD, wchar_t**) {
  g_status_handle = RegisterServiceCtrlHandlerExW(kServiceName, service_control,
                                                   nullptr);
  if (g_status_handle == nullptr) return;
  set_service_status(SERVICE_START_PENDING);
  g_stop_event.reset(CreateEventW(nullptr, TRUE, FALSE, nullptr));
  if (!g_stop_event || !restricted_service_sid_active() ||
      !enable_process_privilege(SE_ASSIGNPRIMARYTOKEN_NAME) ||
      !enable_process_privilege(SE_INCREASE_QUOTA_NAME)) {
    set_service_status(SERVICE_STOPPED, ERROR_ACCESS_DENIED);
    return;
  }
  set_service_status(SERVICE_RUNNING);
  std::vector<std::unique_ptr<connection_worker>> workers;
  DWORD service_error = NO_ERROR;
  while (WaitForSingleObject(g_stop_event.get(), 0) == WAIT_TIMEOUT) {
    prune_connection_workers(workers);
    unique_handle pipe = create_pipe(g_expected_host_sid);
    if (!pipe) {
      service_error = GetLastError();
      break;
    }
    if (!connect_overlapped(pipe.get())) continue;
    auto worker = std::make_unique<connection_worker>();
    worker->pipe = std::move(pipe);
    connection_worker* identity = worker.get();
    worker->thread = std::thread([identity]() {
      serve_one(identity->pipe.get());
      DisconnectNamedPipe(identity->pipe.get());
      identity->done.store(true);
    });
    workers.push_back(std::move(worker));
    expire_abandoned_synthetic_controllers();
  }
  // Break every authenticated channel first. Each worker owns its Job and
  // therefore terminates its complete process tree before returning.
  for (const auto& worker : workers) {
    CancelIoEx(worker->pipe.get(), nullptr);
    DisconnectNamedPipe(worker->pipe.get());
  }
  for (const auto& worker : workers) {
    if (worker->thread.joinable()) worker->thread.join();
  }
  workers.clear();
  // Closing every unnamed Job Object is the service-stop kill boundary.
  {
    std::scoped_lock lock(g_synthetic_controllers_mutex);
    g_synthetic_controllers.clear();
  }
  set_service_status(SERVICE_STOPPED, service_error);
}

bool current_user_sid(std::wstring& result) {
  unique_handle token;
  HANDLE raw = nullptr;
  if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &raw)) return false;
  token.reset(raw);
  DWORD size = 0;
  GetTokenInformation(token.get(), TokenUser, nullptr, 0, &size);
  if (GetLastError() != ERROR_INSUFFICIENT_BUFFER || size == 0) return false;
  std::vector<std::uint8_t> bytes(size);
  if (!GetTokenInformation(token.get(), TokenUser, bytes.data(), size, &size)) {
    return false;
  }
  const auto* user = reinterpret_cast<const TOKEN_USER*>(bytes.data());
  LPWSTR text = nullptr;
  if (!ConvertSidToStringSidW(user->User.Sid, &text)) return false;
  local_ptr text_storage(text);
  result = text;
  return true;
}

int probe_service() {
  if (!WaitNamedPipeW(kPipeName, kIoTimeoutMs)) {
    fail(L"Runtime Broker pipe is unavailable");
    return 2;
  }
  unique_handle pipe(CreateFileW(kPipeName, GENERIC_READ | GENERIC_WRITE, 0,
                                 nullptr, OPEN_EXISTING,
                                 FILE_FLAG_OVERLAPPED | SECURITY_SQOS_PRESENT |
                                     SECURITY_IMPERSONATION,
                                 nullptr));
  if (!pipe) {
    fail(L"Runtime Broker pipe open failed");
    return 3;
  }
  if (!write_exact(pipe.get(), kProbeRequest.data(),
                   static_cast<DWORD>(kProbeRequest.size()))) {
    fail(L"Runtime Broker probe write failed");
    return 4;
  }
  ProbeReceipt receipt{};
  if (!read_exact(pipe.get(), &receipt, static_cast<DWORD>(sizeof(receipt)))) {
    fail(L"Runtime Broker probe read failed");
    return 5;
  }
  std::uint64_t own_creation_time = 0;
  const bool valid =
      std::string(receipt.magic, receipt.magic + 8) == "ARIPROBE" &&
      receipt.version == 5 &&
      (receipt.flags & kRequiredFlags) == kRequiredFlags &&
      receipt.broker_process_id != 0 &&
      receipt.client_process_id == GetCurrentProcessId() &&
      process_creation_time(GetCurrentProcess(), own_creation_time) &&
      receipt.client_creation_time == own_creation_time &&
      receipt.broker_creation_time != 0 && receipt.failure_stage == 0;
  if (!valid) {
    std::cerr << "Runtime Broker authentication failed (stage="
              << receipt.failure_stage << ", flags=" << receipt.flags
              << ")\n";
  }
  std::cout << "{\"schemaVersion\":1,\"serviceBoundaryReady\":"
            << (valid ? "true" : "false")
            << ",\"explicitDacl\":"
            << ((receipt.flags & kFlagExplicitDacl) != 0 ? "true" : "false")
            << ",\"remoteClientsRejected\":"
            << ((receipt.flags & kFlagRemoteRejected) != 0 ? "true" : "false")
            << ",\"clientSidVerified\":"
            << ((receipt.flags & kFlagClientSidVerified) != 0 ? "true" : "false")
            << ",\"restrictedServiceSid\":"
            << ((receipt.flags & kFlagRestrictedServiceSid) != 0 ? "true" : "false")
            << ",\"restrictedClientToken\":"
            << ((receipt.flags & kFlagRestrictedClientToken) != 0 ? "true" : "false")
            << ",\"restrictedClientLaunch\":"
            << ((receipt.flags & kFlagRestrictedClientLaunch) != 0 ? "true" : "false")
            << ",\"failureStage\":" << receipt.failure_stage
            << ","
               "\"runtimeLaunchEnabled\":false,\"productionReady\":false,"
               "\"realProviderCalls\":0}\n";
  SecureZeroMemory(&receipt, sizeof(receipt));
  return valid ? 0 : 6;
}

int restricted_user_child() {
  constexpr char ready[] = "READY\n";
  DWORD written = 0;
  return WriteFile(GetStdHandle(STD_OUTPUT_HANDLE), ready,
                   static_cast<DWORD>(sizeof(ready) - 1), &written, nullptr) &&
                 written == sizeof(ready) - 1
             ? 0
             : 24;
}

}  // namespace

int wmain(int argc, wchar_t** argv) {
  if (argc == 2 && std::wstring(argv[1]) == L"--synthetic-child") {
    Sleep(INFINITE);
    return 0;
  }
  if (argc == 2 && std::wstring(argv[1]) == L"--probe") {
    return probe_service();
  }
  if (argc == 2 &&
      std::wstring(argv[1]) == L"--restricted-user-child") {
    return restricted_user_child();
  }
  if (argc == 3 && std::wstring(argv[1]) == L"--service") {
    local_ptr sid_storage;
    PSID sid = nullptr;
    g_expected_host_sid = argv[2];
    if (!sid_from_string(g_expected_host_sid, sid_storage, sid)) {
      return ERROR_INVALID_SID;
    }
    SERVICE_TABLE_ENTRYW services[] = {
        {const_cast<LPWSTR>(kServiceName), service_main}, {nullptr, nullptr}};
    if (!StartServiceCtrlDispatcherW(services)) {
      return static_cast<int>(GetLastError());
    }
    return 0;
  }
  std::wstring sid;
  if (argc == 2 && std::wstring(argv[1]) == L"--print-current-user-sid" &&
      current_user_sid(sid)) {
    std::wcout << sid << L"\n";
    return 0;
  }
  std::wcerr << L"Usage: broker --service <host-sid> | --probe | "
                L"--print-current-user-sid\n";
  return ERROR_INVALID_PARAMETER;
}
