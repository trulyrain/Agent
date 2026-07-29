#define WIN32_LEAN_AND_MEAN
#include <windows.h>

#include <array>
#include <cstring>
#include <cstdint>
#include <iostream>
#include <string>
#include <thread>
#include <vector>

namespace {

constexpr DWORD kTimeoutMs = 10000;
constexpr std::size_t kMaxOutputBytes = 64 * 1024;
constexpr DWORD kFailureExitCode = 0xE0030001;

class unique_handle {
 public:
  unique_handle() = default;
  explicit unique_handle(HANDLE value) : value_(value) {}
  ~unique_handle() { reset(); }
  unique_handle(const unique_handle&) = delete;
  unique_handle& operator=(const unique_handle&) = delete;
  unique_handle(unique_handle&& other) noexcept : value_(other.release()) {}
  unique_handle& operator=(unique_handle&& other) noexcept {
    if (this != &other) reset(other.release());
    return *this;
  }
  HANDLE get() const { return value_; }
  explicit operator bool() const {
    return value_ != nullptr && value_ != INVALID_HANDLE_VALUE;
  }
  HANDLE release() {
    HANDLE value = value_;
    value_ = nullptr;
    return value;
  }
  void reset(HANDLE value = nullptr) {
    if (*this) CloseHandle(value_);
    value_ = value;
  }

 private:
  HANDLE value_ = nullptr;
};

class pseudo_console {
 public:
  pseudo_console() = default;
  ~pseudo_console() { reset(); }
  pseudo_console(const pseudo_console&) = delete;
  pseudo_console& operator=(const pseudo_console&) = delete;
  HPCON* address() { return &value_; }
  HPCON get() const { return value_; }
  explicit operator bool() const { return value_ != nullptr; }
  void reset() {
    if (value_) ClosePseudoConsole(value_);
    value_ = nullptr;
  }

 private:
  HPCON value_ = nullptr;
};

class attribute_list {
 public:
  bool initialize(DWORD count) {
    SIZE_T bytes = 0;
    InitializeProcThreadAttributeList(nullptr, count, 0, &bytes);
    if (bytes == 0) return false;
    storage_.resize(bytes);
    list_ = reinterpret_cast<LPPROC_THREAD_ATTRIBUTE_LIST>(storage_.data());
    if (!InitializeProcThreadAttributeList(list_, count, 0, &bytes)) {
      list_ = nullptr;
      storage_.clear();
      return false;
    }
    return true;
  }
  ~attribute_list() {
    if (list_) DeleteProcThreadAttributeList(list_);
  }
  LPPROC_THREAD_ATTRIBUTE_LIST get() const { return list_; }

 private:
  std::vector<std::uint8_t> storage_;
  LPPROC_THREAD_ATTRIBUTE_LIST list_ = nullptr;
};

struct temporary_directory {
  std::wstring path;
  ~temporary_directory() {
    if (!path.empty()) RemoveDirectoryW(path.c_str());
  }
};

bool create_temporary_directory(temporary_directory& result) {
  std::array<wchar_t, MAX_PATH + 1> root{};
  const DWORD length =
      GetTempPathW(static_cast<DWORD>(root.size()), root.data());
  if (length == 0 || length >= root.size()) return false;
  std::array<wchar_t, MAX_PATH + 1> candidate{};
  if (!GetTempFileNameW(root.data(), L"ari", 0, candidate.data())) {
    return false;
  }
  if (!DeleteFileW(candidate.data()) ||
      !CreateDirectoryW(candidate.data(), nullptr)) {
    return false;
  }
  result.path = candidate.data();
  return true;
}

bool module_path(std::wstring& result) {
  std::array<wchar_t, 32768> path{};
  const DWORD length =
      GetModuleFileNameW(nullptr, path.data(), static_cast<DWORD>(path.size()));
  if (length == 0 || length >= path.size()) return false;
  result.assign(path.data(), length);
  return true;
}

bool environment_value(const wchar_t* name, std::wstring& value) {
  const DWORD required = GetEnvironmentVariableW(name, nullptr, 0);
  if (required <= 1 || required > 32767) return false;
  std::vector<wchar_t> buffer(required);
  const DWORD copied =
      GetEnvironmentVariableW(name, buffer.data(), required);
  if (copied == 0 || copied >= required) return false;
  value.assign(buffer.data(), copied);
  return true;
}

bool minimal_environment(std::vector<wchar_t>& result) {
  std::wstring system_root;
  std::wstring windir;
  if (!environment_value(L"SystemRoot", system_root) ||
      !environment_value(L"WINDIR", windir)) {
    return false;
  }
  const std::wstring first = L"SystemRoot=" + system_root;
  const std::wstring second = L"WINDIR=" + windir;
  result.clear();
  result.insert(result.end(), first.begin(), first.end());
  result.push_back(L'\0');
  result.insert(result.end(), second.begin(), second.end());
  result.push_back(L'\0');
  result.push_back(L'\0');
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
  result = std::move(job);
  return true;
}

bool active_process_count(HANDLE job, DWORD& result) {
  JOBOBJECT_BASIC_ACCOUNTING_INFORMATION information{};
  if (!QueryInformationJobObject(job, JobObjectBasicAccountingInformation,
                                 &information, sizeof(information), nullptr)) {
    return false;
  }
  result = information.ActiveProcesses;
  return true;
}

bool wait_for_job_empty(HANDLE job) {
  const ULONGLONG deadline = GetTickCount64() + kTimeoutMs;
  while (GetTickCount64() < deadline) {
    DWORD count = 0;
    if (!active_process_count(job, count)) return false;
    if (count == 0) return true;
    Sleep(20);
  }
  return false;
}

bool write_all(HANDLE output, const void* input, DWORD bytes) {
  const auto* cursor = static_cast<const std::uint8_t*>(input);
  DWORD remaining = bytes;
  while (remaining > 0) {
    DWORD written = 0;
    if (!WriteFile(output, cursor, remaining, &written, nullptr) ||
        written == 0) {
      return false;
    }
    cursor += written;
    remaining -= written;
  }
  return true;
}

bool read_output_to_eof(HANDLE input,
                        std::vector<std::uint8_t>& output) {
  std::array<std::uint8_t, 4096> chunk{};
  while (true) {
    DWORD read = 0;
    if (!ReadFile(input, chunk.data(), static_cast<DWORD>(chunk.size()),
                  &read, nullptr)) {
      return GetLastError() == ERROR_BROKEN_PIPE;
    }
    if (read == 0) return true;
    if (output.size() + read > kMaxOutputBytes) return false;
    output.insert(output.end(), chunk.begin(), chunk.begin() + read);
  }
}

bool contains_marker(const std::vector<std::uint8_t>& output) {
  constexpr std::array<std::uint8_t, 21> marker = {
      'A', 'R', 'I', '-', 'C', 'O', 'N', 'P', 'T', 'Y', '-',
      'J', 'O', 'B', '-', 'C', 'A', 'N', 'A', 'R', 'Y'};
  std::vector<std::uint8_t> printable;
  printable.reserve(output.size());
  for (std::size_t i = 0; i < output.size(); ++i) {
    if (output[i] == 0x1b && i + 1 < output.size() &&
        output[i + 1] == '[') {
      i += 2;
      while (i < output.size() &&
             !(output[i] >= 0x40 && output[i] <= 0x7e)) {
        ++i;
      }
      continue;
    }
    if (output[i] >= 0x20 && output[i] != 0x7f) {
      printable.push_back(output[i]);
    }
  }
  if (printable.size() < marker.size()) return false;
  for (std::size_t i = 0; i + marker.size() <= printable.size(); ++i) {
    bool equal = true;
    for (std::size_t j = 0; j < marker.size(); ++j) {
      if (printable[i + j] != marker[j]) {
        equal = false;
        break;
      }
    }
    if (equal) return true;
  }
  return false;
}

bool contains_ascii(const std::vector<std::uint8_t>& output,
                    const char* token) {
  const std::size_t length = std::strlen(token);
  if (length == 0 || output.size() < length) return false;
  for (std::size_t i = 0; i + length <= output.size(); ++i) {
    if (std::memcmp(output.data() + i, token, length) == 0) return true;
  }
  return false;
}

bool contains_utf16_ascii(const std::vector<std::uint8_t>& output,
                          const char* token) {
  const std::size_t length = std::strlen(token);
  if (length == 0 || output.size() < length * 2) return false;
  for (std::size_t i = 0; i + length * 2 <= output.size(); ++i) {
    bool equal = true;
    for (std::size_t j = 0; j < length; ++j) {
      if (output[i + j * 2] != static_cast<std::uint8_t>(token[j]) ||
          output[i + j * 2 + 1] != 0) {
        equal = false;
        break;
      }
    }
    if (equal) return true;
  }
  return false;
}

int run_canary() {
  temporary_directory workspace;
  unique_handle input_read;
  unique_handle input_write;
  unique_handle output_read;
  unique_handle output_write;
  unique_handle job;
  pseudo_console conpty;
  attribute_list attributes;
  unique_handle process;
  unique_handle thread;

  if (!create_temporary_directory(workspace)) return 10;
  HANDLE raw_input_read = nullptr;
  HANDLE raw_input_write = nullptr;
  HANDLE raw_output_read = nullptr;
  HANDLE raw_output_write = nullptr;
  SECURITY_ATTRIBUTES pipe_security{};
  pipe_security.nLength = sizeof(pipe_security);
  pipe_security.bInheritHandle = TRUE;
  if (!CreatePipe(&raw_input_read, &raw_input_write, &pipe_security, 0) ||
      !CreatePipe(&raw_output_read, &raw_output_write, &pipe_security, 0)) {
    if (raw_input_read) CloseHandle(raw_input_read);
    if (raw_input_write) CloseHandle(raw_input_write);
    if (raw_output_read) CloseHandle(raw_output_read);
    if (raw_output_write) CloseHandle(raw_output_write);
    return 11;
  }
  input_read.reset(raw_input_read);
  input_write.reset(raw_input_write);
  output_read.reset(raw_output_read);
  output_write.reset(raw_output_write);
  if (!SetHandleInformation(input_write.get(), HANDLE_FLAG_INHERIT, 0) ||
      !SetHandleInformation(output_read.get(), HANDLE_FLAG_INHERIT, 0)) {
    return 11;
  }

  const COORD initial_size{120, 36};
  if (FAILED(CreatePseudoConsole(initial_size, input_read.get(),
                                 output_write.get(), 0, conpty.address()))) {
    return 12;
  }
  input_read.reset();
  output_write.reset();

  if (!create_kill_on_close_job(job) || !attributes.initialize(2)) return 13;
  HPCON conpty_value = conpty.get();
  HANDLE job_value = job.get();
  if (!UpdateProcThreadAttribute(
          attributes.get(), 0, PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE,
          conpty_value, sizeof(conpty_value), nullptr, nullptr) ||
      !UpdateProcThreadAttribute(attributes.get(), 0,
                                 PROC_THREAD_ATTRIBUTE_JOB_LIST, &job_value,
                                 sizeof(job_value), nullptr, nullptr)) {
    return 14;
  }

  std::wstring executable;
  if (!module_path(executable)) return 15;
  std::wstring command =
      L"\"" + executable + L"\" --conpty-child";
  std::vector<wchar_t> mutable_command(command.begin(), command.end());
  mutable_command.push_back(L'\0');
  std::vector<wchar_t> environment;
  if (!minimal_environment(environment)) return 16;

  STARTUPINFOEXW startup{};
  startup.StartupInfo.cb = sizeof(startup);
  startup.lpAttributeList = attributes.get();
  PROCESS_INFORMATION information{};
  const BOOL created = CreateProcessW(
      executable.c_str(), mutable_command.data(), nullptr, nullptr, FALSE,
      EXTENDED_STARTUPINFO_PRESENT | CREATE_SUSPENDED |
          CREATE_UNICODE_ENVIRONMENT,
      environment.data(), workspace.path.c_str(), &startup.StartupInfo,
      &information);
  SecureZeroMemory(mutable_command.data(),
                   mutable_command.size() * sizeof(wchar_t));
  SecureZeroMemory(environment.data(),
                   environment.size() * sizeof(wchar_t));
  if (!created) return 17;
  process.reset(information.hProcess);
  thread.reset(information.hThread);

  BOOL in_job = FALSE;
  if (!IsProcessInJob(process.get(), job.get(), &in_job) || !in_job) {
    TerminateJobObject(job.get(), kFailureExitCode);
    return 18;
  }
  const COORD resized{132, 40};
  if (FAILED(ResizePseudoConsole(conpty.get(), resized))) {
    TerminateJobObject(job.get(), kFailureExitCode);
    return 21;
  }
  constexpr char input[] = "CANARY\r\n";
  if (!write_all(input_write.get(), input,
                 static_cast<DWORD>(sizeof(input) - 1))) {
    TerminateJobObject(job.get(), kFailureExitCode);
    return 20;
  }
  if (ResumeThread(thread.get()) == static_cast<DWORD>(-1)) {
    TerminateJobObject(job.get(), kFailureExitCode);
    return 19;
  }
  thread.reset();
  std::vector<std::uint8_t> output;
  bool output_ok = false;
  std::thread output_reader([&]() {
    output_ok = read_output_to_eof(output_read.get(), output);
  });

  if (WaitForSingleObject(process.get(), kTimeoutMs) != WAIT_OBJECT_0) {
    TerminateJobObject(job.get(), kFailureExitCode);
    WaitForSingleObject(process.get(), kTimeoutMs);
    input_write.reset();
    conpty.reset();
    output_reader.join();
    return 22;
  }
  DWORD exit_code = 0;
  if (!GetExitCodeProcess(process.get(), &exit_code) || exit_code != 0) {
    std::cerr << "processExitCode=" << exit_code << std::endl;
    TerminateJobObject(job.get(), kFailureExitCode);
    input_write.reset();
    conpty.reset();
    output_reader.join();
    return 23;
  }
  input_write.reset();
  process.reset();
  conpty.reset();
  output_reader.join();

  const bool drained = output_ok;
  const bool marker_found = contains_marker(output);
  if (!drained || !marker_found) {
    std::size_t printable_count = 0;
    std::size_t zero_count = 0;
    for (const auto byte : output) {
      if (byte >= 0x20 && byte <= 0x7e) ++printable_count;
      if (byte == 0) ++zero_count;
    }
    std::cerr << "drained=" << (drained ? 1 : 0)
              << " outputBytes=" << output.size()
              << " printableBytes=" << printable_count
              << " zeroBytes=" << zero_count
              << " markerFound=" << (marker_found ? 1 : 0)
              << " ari=" << (contains_ascii(output, "ARI") ? 1 : 0)
              << " conpty=" << (contains_ascii(output, "CONPTY") ? 1 : 0)
              << " job=" << (contains_ascii(output, "JOB") ? 1 : 0)
              << " canary=" << (contains_ascii(output, "CANARY") ? 1 : 0)
              << " utf16Canary="
              << (contains_utf16_ascii(output, "CANARY") ? 1 : 0)
              << std::endl;
    SecureZeroMemory(output.data(), output.size());
    return 24;
  }
  SecureZeroMemory(output.data(), output.size());
  output.clear();
  output_read.reset();
  if (!wait_for_job_empty(job.get())) {
    TerminateJobObject(job.get(), kFailureExitCode);
    return 25;
  }

  std::cout
      << "{\"schemaVersion\":1,\"conptyCreated\":true,"
         "\"creationTimeJobBindingVerified\":true,"
         "\"inputVerified\":true,\"resizeVerified\":true,"
         "\"boundedOutputVerified\":true,\"treeEmptyVerified\":true,"
         "\"fixedSyntheticChild\":true,\"isolatedTemporaryWorkspace\":true,"
         "\"runtimeLaunchEnabled\":false,\"productionReady\":false}"
      << std::endl;
  return 0;
}

int conpty_child() {
  unique_handle console_input(
      CreateFileW(L"CONIN$", GENERIC_READ | GENERIC_WRITE,
                  FILE_SHARE_READ | FILE_SHARE_WRITE, nullptr, OPEN_EXISTING,
                  0, nullptr));
  unique_handle console_output(
      CreateFileW(L"CONOUT$", GENERIC_READ | GENERIC_WRITE,
                  FILE_SHARE_READ | FILE_SHARE_WRITE, nullptr, OPEN_EXISTING,
                  0, nullptr));
  if (!console_input || !console_output) return 5;
  std::array<char, 64> input{};
  DWORD read = 0;
  if (!ReadFile(console_input.get(), input.data(),
                static_cast<DWORD>(input.size()), &read, nullptr) ||
      read == 0) {
    return 2;
  }
  constexpr char expected[] = "CANARY";
  bool matched = false;
  for (DWORD i = 0; i + sizeof(expected) - 1 <= read; ++i) {
    if (std::memcmp(input.data() + i, expected,
                    sizeof(expected) - 1) == 0) {
      matched = true;
      break;
    }
  }
  SecureZeroMemory(input.data(), input.size());
  if (!matched) return 3;
  constexpr char marker[] = "ARI-CONPTY-JOB-CANARY";
  DWORD written = 0;
  if (!WriteFile(console_output.get(), marker,
                 static_cast<DWORD>(sizeof(marker) - 1), &written,
                 nullptr) ||
      written != sizeof(marker) - 1) {
    return 4;
  }
  return 0;
}

}  // namespace

int wmain(int argc, wchar_t** argv) {
  if (argc == 2 && std::wstring(argv[1]) == L"--conpty-child") {
    return conpty_child();
  }
  if (argc != 1) return 64;
  return run_canary();
}
