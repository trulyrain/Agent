#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>

#include <algorithm>
#include <array>
#include <chrono>
#include <cstdint>
#include <iostream>
#include <memory>
#include <sstream>
#include <stdexcept>
#include <string>
#include <string_view>
#include <thread>
#include <vector>

namespace {

constexpr DWORD kAuditExitCode = 0xE0000001;
constexpr DWORD kReadyTimeoutMs = 10'000;
constexpr DWORD kExitTimeoutMs = 10'000;
constexpr DWORD kCanaryTimeoutMs = 120'000;
constexpr std::size_t kMaximumJobProcesses = 32;
constexpr std::size_t kMaximumCanaryOutputBytes = 4 * 1024 * 1024;
constexpr wchar_t kInstalledBrokerPipe[] =
    L"\\\\.\\pipe\\AriRuntimeBroker-v2";

class unique_handle {
 public:
  unique_handle() = default;
  explicit unique_handle(HANDLE value) : value_(value) {}
  unique_handle(const unique_handle&) = delete;
  unique_handle& operator=(const unique_handle&) = delete;
  unique_handle(unique_handle&& other) noexcept : value_(other.release()) {}
  unique_handle& operator=(unique_handle&& other) noexcept {
    if (this != &other) reset(other.release());
    return *this;
  }
  ~unique_handle() { reset(); }

  [[nodiscard]] HANDLE get() const { return value_; }
  [[nodiscard]] explicit operator bool() const {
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

class attribute_list {
 public:
  explicit attribute_list(DWORD count) {
    SIZE_T bytes = 0;
    InitializeProcThreadAttributeList(nullptr, count, 0, &bytes);
    if (bytes == 0) throw std::runtime_error("attribute_size_failed");
    storage_.resize(bytes);
    list_ = reinterpret_cast<LPPROC_THREAD_ATTRIBUTE_LIST>(storage_.data());
    if (!InitializeProcThreadAttributeList(list_, count, 0, &bytes)) {
      throw std::runtime_error("attribute_init_failed");
    }
  }
  attribute_list(const attribute_list&) = delete;
  attribute_list& operator=(const attribute_list&) = delete;
  ~attribute_list() {
    if (list_) DeleteProcThreadAttributeList(list_);
  }
  [[nodiscard]] LPPROC_THREAD_ATTRIBUTE_LIST get() const { return list_; }

 private:
  std::vector<std::byte> storage_;
  LPPROC_THREAD_ATTRIBUTE_LIST list_ = nullptr;
};

struct process_identity {
  DWORD pid = 0;
  std::uint64_t creation_time = 0;
};

struct spawned_tree {
  unique_handle job;
  unique_handle root_process;
  process_identity root;
  process_identity leaf;
  std::vector<process_identity> job_processes;
  bool breakaway_blocked = false;
  bool broker_handle_duplication_blocked = false;
  bool same_user_broker_termination_allowed = false;
  bool restricted_token = false;
  bool low_integrity = false;
  bool environment_allowlisted = false;
  bool root_bound_to_job = false;
  bool process_list_contains_tree = false;
};

struct audit_result {
  bool success = false;
  bool job_list_bound_at_creation = false;
  bool breakaway_blocked = false;
  bool broker_handle_duplication_blocked = false;
  bool same_user_broker_termination_allowed = false;
  bool restricted_token = false;
  bool low_integrity = false;
  bool environment_allowlisted = false;
  bool terminate_job_verified = false;
  bool kill_on_job_close_verified = false;
  std::string failure_code = "audit_failed";
};

std::wstring executable_path() {
  std::vector<wchar_t> buffer(32'768);
  const DWORD length = GetModuleFileNameW(
      nullptr, buffer.data(), static_cast<DWORD>(buffer.size()));
  if (length == 0 || length >= buffer.size()) {
    throw std::runtime_error("module_path_failed");
  }
  return std::wstring(buffer.data(), length);
}

std::wstring quoted(const std::wstring& value) {
  std::wstring result = L"\"";
  for (const wchar_t character : value) {
    if (character == L'\"') result.push_back(L'\\');
    result.push_back(character);
  }
  result.push_back(L'\"');
  return result;
}

std::uint64_t file_time_value(const FILETIME& value) {
  ULARGE_INTEGER combined{};
  combined.LowPart = value.dwLowDateTime;
  combined.HighPart = value.dwHighDateTime;
  return combined.QuadPart;
}

process_identity process_identity_for(HANDLE process, DWORD pid) {
  FILETIME created{}, exited{}, kernel{}, user{};
  if (!GetProcessTimes(process, &created, &exited, &kernel, &user)) {
    throw std::runtime_error("process_identity_failed");
  }
  return {pid, file_time_value(created)};
}

unique_handle open_process(DWORD pid, DWORD access) {
  return unique_handle(OpenProcess(access, FALSE, pid));
}

struct token_security_state {
  bool restricting_sids = false;
  bool interactive_deny_only = false;
  bool privileges_minimized = false;
  bool low_integrity = false;

  [[nodiscard]] bool restricted_policy() const {
    return (restricting_sids || interactive_deny_only) &&
           privileges_minimized;
  }
};

token_security_state query_token_security(HANDLE token) {
  token_security_state result;
  result.restricting_sids = IsTokenRestricted(token) != FALSE;

  SID_IDENTIFIER_AUTHORITY nt_authority = SECURITY_NT_AUTHORITY;
  PSID interactive_sid = nullptr;
  if (!AllocateAndInitializeSid(&nt_authority, 1, SECURITY_INTERACTIVE_RID, 0,
                                0, 0, 0, 0, 0, 0, &interactive_sid)) {
    throw std::runtime_error("interactive_sid_create_failed");
  }
  DWORD group_bytes = 0;
  GetTokenInformation(token, TokenGroups, nullptr, 0, &group_bytes);
  if (group_bytes == 0 || GetLastError() != ERROR_INSUFFICIENT_BUFFER) {
    FreeSid(interactive_sid);
    throw std::runtime_error("token_groups_size_failed");
  }
  std::vector<std::byte> group_storage(group_bytes);
  if (!GetTokenInformation(token, TokenGroups, group_storage.data(),
                           group_bytes, &group_bytes)) {
    FreeSid(interactive_sid);
    throw std::runtime_error("token_groups_query_failed");
  }
  const auto* groups =
      reinterpret_cast<const TOKEN_GROUPS*>(group_storage.data());
  for (DWORD index = 0; index < groups->GroupCount; ++index) {
    if (EqualSid(groups->Groups[index].Sid, interactive_sid)) {
      result.interactive_deny_only =
          (groups->Groups[index].Attributes & SE_GROUP_USE_FOR_DENY_ONLY) != 0;
      break;
    }
  }
  FreeSid(interactive_sid);

  LUID change_notify{};
  if (!LookupPrivilegeValueW(nullptr, SE_CHANGE_NOTIFY_NAME, &change_notify)) {
    throw std::runtime_error("change_notify_lookup_failed");
  }
  DWORD privilege_bytes = 0;
  GetTokenInformation(token, TokenPrivileges, nullptr, 0, &privilege_bytes);
  if (privilege_bytes == 0 || GetLastError() != ERROR_INSUFFICIENT_BUFFER) {
    throw std::runtime_error("token_privileges_size_failed");
  }
  std::vector<std::byte> privilege_storage(privilege_bytes);
  if (!GetTokenInformation(token, TokenPrivileges, privilege_storage.data(),
                           privilege_bytes, &privilege_bytes)) {
    throw std::runtime_error("token_privileges_query_failed");
  }
  const auto* privileges =
      reinterpret_cast<const TOKEN_PRIVILEGES*>(privilege_storage.data());
  result.privileges_minimized = true;
  for (DWORD index = 0; index < privileges->PrivilegeCount; ++index) {
    const auto& privilege = privileges->Privileges[index];
    const bool enabled =
        (privilege.Attributes & SE_PRIVILEGE_ENABLED) != 0;
    const bool allowed =
        privilege.Luid.LowPart == change_notify.LowPart &&
        privilege.Luid.HighPart == change_notify.HighPart;
    if (enabled && !allowed) {
      result.privileges_minimized = false;
      break;
    }
  }

  DWORD bytes = 0;
  GetTokenInformation(token, TokenIntegrityLevel, nullptr, 0, &bytes);
  if (bytes == 0 || GetLastError() != ERROR_INSUFFICIENT_BUFFER) {
    throw std::runtime_error("token_integrity_size_failed");
  }
  std::vector<std::byte> storage(bytes);
  if (!GetTokenInformation(token, TokenIntegrityLevel, storage.data(), bytes,
                           &bytes)) {
    throw std::runtime_error("token_integrity_query_failed");
  }
  const auto* label =
      reinterpret_cast<const TOKEN_MANDATORY_LABEL*>(storage.data());
  const UCHAR count = *GetSidSubAuthorityCount(label->Label.Sid);
  if (count == 0) throw std::runtime_error("token_integrity_invalid");
  const DWORD integrity =
      *GetSidSubAuthority(label->Label.Sid, static_cast<DWORD>(count - 1));
  result.low_integrity = integrity <= SECURITY_MANDATORY_LOW_RID;
  return result;
}

token_security_state query_process_security(HANDLE process) {
  HANDLE token_raw = nullptr;
  if (!OpenProcessToken(process, TOKEN_QUERY, &token_raw)) {
    throw std::runtime_error("process_token_open_failed");
  }
  unique_handle token(token_raw);
  return query_token_security(token.get());
}

unique_handle create_restricted_token(bool low_integrity = true) {
  HANDLE current_raw = nullptr;
  const DWORD access = TOKEN_ASSIGN_PRIMARY | TOKEN_DUPLICATE | TOKEN_QUERY |
                       TOKEN_ADJUST_DEFAULT;
  if (!OpenProcessToken(GetCurrentProcess(), access, &current_raw)) {
    throw std::runtime_error("broker_token_open_failed");
  }
  unique_handle current(current_raw);

  SID_IDENTIFIER_AUTHORITY nt_authority = SECURITY_NT_AUTHORITY;
  PSID interactive_sid = nullptr;
  if (!AllocateAndInitializeSid(&nt_authority, 1, SECURITY_INTERACTIVE_RID, 0,
                                0, 0, 0, 0, 0, 0, &interactive_sid)) {
    throw std::runtime_error("interactive_sid_create_failed");
  }
  SID_AND_ATTRIBUTES disabled_interactive{};
  disabled_interactive.Sid = interactive_sid;
  HANDLE restricted_raw = nullptr;
  const BOOL restricted_created = CreateRestrictedToken(
      current.get(), DISABLE_MAX_PRIVILEGE, 1, &disabled_interactive, 0,
      nullptr, 0, nullptr, &restricted_raw);
  FreeSid(interactive_sid);
  if (!restricted_created) {
    throw std::runtime_error("restricted_token_create_failed");
  }
  unique_handle restricted(restricted_raw);

  if (low_integrity) {
    SID_IDENTIFIER_AUTHORITY mandatory_authority =
        SECURITY_MANDATORY_LABEL_AUTHORITY;
    PSID low_sid = nullptr;
    if (!AllocateAndInitializeSid(
            &mandatory_authority, 1, SECURITY_MANDATORY_LOW_RID, 0, 0, 0, 0,
            0, 0, 0, &low_sid)) {
      throw std::runtime_error("low_integrity_sid_create_failed");
    }
    TOKEN_MANDATORY_LABEL label{};
    label.Label.Attributes = SE_GROUP_INTEGRITY | SE_GROUP_INTEGRITY_ENABLED;
    label.Label.Sid = low_sid;
    const DWORD label_bytes =
        static_cast<DWORD>(sizeof(label) + GetLengthSid(low_sid));
    const BOOL label_set = SetTokenInformation(
        restricted.get(), TokenIntegrityLevel, &label, label_bytes);
    FreeSid(low_sid);
    if (!label_set) {
      throw std::runtime_error("low_integrity_token_set_failed");
    }
  }

  const auto state = query_token_security(restricted.get());
  if (!state.interactive_deny_only || !state.privileges_minimized ||
      (low_integrity && !state.low_integrity)) {
    throw std::runtime_error("restricted_token_verify_failed");
  }
  return restricted;
}

std::vector<wchar_t> safe_environment_block() {
  const std::vector<std::wstring> names{L"SystemRoot", L"WINDIR"};
  std::vector<wchar_t> block;
  for (const auto& name : names) {
    const DWORD required = GetEnvironmentVariableW(name.c_str(), nullptr, 0);
    if (required == 0) continue;
    std::vector<wchar_t> value(required);
    const DWORD length =
        GetEnvironmentVariableW(name.c_str(), value.data(), required);
    if (length == 0 || length >= required) {
      throw std::runtime_error("environment_allowlist_failed");
    }
    const std::wstring entry = name + L"=" + std::wstring(value.data(), length);
    block.insert(block.end(), entry.begin(), entry.end());
    block.push_back(L'\0');
  }
  block.push_back(L'\0');
  return block;
}

std::vector<wchar_t> safe_codex_auth_environment_block() {
  const std::vector<std::wstring> names{
      L"SystemRoot", L"WINDIR", L"USERPROFILE", L"HOME",
      L"LOCALAPPDATA", L"APPDATA", L"TEMP", L"TMP", L"CODEX_HOME"};
  std::vector<wchar_t> block;
  for (const auto& name : names) {
    const DWORD required =
        GetEnvironmentVariableW(name.c_str(), nullptr, 0);
    if (required == 0) continue;
    std::vector<wchar_t> value(required);
    const DWORD length =
        GetEnvironmentVariableW(name.c_str(), value.data(), required);
    if (length == 0 || length >= required) {
      throw std::runtime_error("codex_environment_allowlist_failed");
    }
    const std::wstring entry =
        name + L"=" + std::wstring(value.data(), length);
    block.insert(block.end(), entry.begin(), entry.end());
    block.push_back(L'\0');
  }
  block.push_back(L'\0');
  return block;
}

bool current_environment_is_allowlisted() {
  wchar_t* raw = GetEnvironmentStringsW();
  if (!raw) return false;
  bool valid = true;
  bool system_root = false;
  bool windows_directory = false;
  for (const wchar_t* cursor = raw; *cursor != L'\0';) {
    const std::wstring entry(cursor);
    cursor += entry.size() + 1;
    const auto separator = entry.find(L'=');
    if (separator == std::wstring::npos || separator == 0) {
      valid = false;
      break;
    }
    const std::wstring name = entry.substr(0, separator);
    if (CompareStringOrdinal(name.c_str(), -1, L"SystemRoot", -1, TRUE) ==
        CSTR_EQUAL) {
      system_root = true;
    } else if (CompareStringOrdinal(name.c_str(), -1, L"WINDIR", -1,
                                    TRUE) == CSTR_EQUAL) {
      windows_directory = true;
    } else {
      valid = false;
      break;
    }
  }
  FreeEnvironmentStringsW(raw);
  return valid && system_root && windows_directory;
}

unique_handle create_job() {
  unique_handle job(CreateJobObjectW(nullptr, nullptr));
  if (!job) throw std::runtime_error("job_create_failed");

  JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits{};
  limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
  if (!SetInformationJobObject(job.get(), JobObjectExtendedLimitInformation,
                               &limits, sizeof(limits))) {
    throw std::runtime_error("job_limit_set_failed");
  }
  JOBOBJECT_EXTENDED_LIMIT_INFORMATION verified{};
  if (!QueryInformationJobObject(job.get(), JobObjectExtendedLimitInformation,
                                 &verified, sizeof(verified), nullptr) ||
      (verified.BasicLimitInformation.LimitFlags &
       JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE) == 0 ||
      (verified.BasicLimitInformation.LimitFlags &
       (JOB_OBJECT_LIMIT_BREAKAWAY_OK |
        JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK)) != 0) {
    throw std::runtime_error("job_limit_verify_failed");
  }
  return job;
}

std::vector<DWORD> job_process_ids(HANDLE job) {
  const std::size_t bytes =
      sizeof(JOBOBJECT_BASIC_PROCESS_ID_LIST) +
      (kMaximumJobProcesses - 1) * sizeof(ULONG_PTR);
  std::vector<std::byte> storage(bytes);
  auto* list = reinterpret_cast<JOBOBJECT_BASIC_PROCESS_ID_LIST*>(storage.data());
  if (!QueryInformationJobObject(job, JobObjectBasicProcessIdList, list,
                                 static_cast<DWORD>(storage.size()), nullptr)) {
    throw std::runtime_error("job_query_failed");
  }
  if (list->NumberOfAssignedProcesses > kMaximumJobProcesses ||
      list->NumberOfProcessIdsInList > kMaximumJobProcesses ||
      list->NumberOfAssignedProcesses != list->NumberOfProcessIdsInList) {
    throw std::runtime_error("job_process_list_unbounded");
  }
  std::vector<DWORD> result;
  for (DWORD index = 0; index < list->NumberOfProcessIdsInList; ++index) {
    const auto pid = static_cast<DWORD>(list->ProcessIdList[index]);
    if (pid == 0) throw std::runtime_error("job_process_identity_invalid");
    result.push_back(pid);
  }
  std::sort(result.begin(), result.end());
  return result;
}

bool wait_for_exit(HANDLE process, DWORD timeout_ms = kExitTimeoutMs) {
  return process && WaitForSingleObject(process, timeout_ms) == WAIT_OBJECT_0;
}

bool wait_for_job_empty(HANDLE job, DWORD timeout_ms = kExitTimeoutMs) {
  const auto deadline = GetTickCount64() + timeout_ms;
  while (GetTickCount64() < deadline) {
    if (job_process_ids(job).empty()) return true;
    Sleep(10);
  }
  return false;
}

std::vector<unique_handle> open_job_process_handles(
    const std::vector<process_identity>& processes) {
  std::vector<unique_handle> handles;
  for (const auto& identity : processes) {
    auto process = open_process(identity.pid, SYNCHRONIZE);
    if (!process) {
      if (GetLastError() == ERROR_INVALID_PARAMETER) continue;
      throw std::runtime_error("job_process_open_failed");
    }
    handles.push_back(std::move(process));
  }
  return handles;
}

bool wait_for_all_exits(const std::vector<unique_handle>& processes) {
  for (const auto& process : processes) {
    if (!wait_for_exit(process.get())) return false;
  }
  return true;
}

std::string read_ready_line(HANDLE pipe, HANDLE root_process) {
  const auto deadline = GetTickCount64() + kReadyTimeoutMs;
  std::string line;
  while (GetTickCount64() < deadline) {
    DWORD available = 0;
    if (!PeekNamedPipe(pipe, nullptr, 0, nullptr, &available, nullptr)) {
      DWORD exit_code = STILL_ACTIVE;
      if (GetExitCodeProcess(root_process, &exit_code) &&
          exit_code != STILL_ACTIVE) {
        if (exit_code == 11) throw std::runtime_error("tree_root_leaf_failed");
        if (exit_code == 12) {
          throw std::runtime_error("tree_root_exception_failed");
        }
        throw std::runtime_error("tree_root_initialization_failed");
      }
      throw std::runtime_error("ready_pipe_failed");
    }
    if (available > 0) {
      char buffer[512];
      DWORD read = 0;
      const DWORD requested = std::min<DWORD>(
          available, static_cast<DWORD>(sizeof(buffer)));
      if (!ReadFile(pipe, buffer, requested, &read, nullptr)) {
        throw std::runtime_error("ready_read_failed");
      }
      line.append(buffer, read);
      const auto newline = line.find('\n');
      if (newline != std::string::npos) {
        const std::size_t length =
            newline > 0 && line[newline - 1] == '\r' ? newline - 1 : newline;
        return line.substr(0, length);
      }
      if (line.size() > 1024) throw std::runtime_error("ready_line_unbounded");
    }
    if (WaitForSingleObject(root_process, 0) == WAIT_OBJECT_0) {
      throw std::runtime_error("tree_root_exited_early");
    }
    Sleep(10);
  }
  throw std::runtime_error("ready_timeout");
}

spawned_tree spawn_tree() {
  spawned_tree tree;
  tree.job = create_job();
  auto restricted_token = create_restricted_token();
  auto environment = safe_environment_block();

  SECURITY_ATTRIBUTES inheritable{sizeof(SECURITY_ATTRIBUTES), nullptr, TRUE};
  HANDLE read_raw = nullptr;
  HANDLE write_raw = nullptr;
  if (!CreatePipe(&read_raw, &write_raw, &inheritable, 0)) {
    throw std::runtime_error("ready_pipe_create_failed");
  }
  unique_handle read_pipe(read_raw);
  unique_handle write_pipe(write_raw);
  if (!SetHandleInformation(read_pipe.get(), HANDLE_FLAG_INHERIT, 0)) {
    throw std::runtime_error("ready_pipe_protect_failed");
  }
  unique_handle null_input(CreateFileW(
      L"NUL", GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE, &inheritable,
      OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr));
  if (!null_input) throw std::runtime_error("null_input_failed");

  attribute_list attributes(2);
  HANDLE jobs[] = {tree.job.get()};
  if (!UpdateProcThreadAttribute(attributes.get(), 0,
                                 PROC_THREAD_ATTRIBUTE_JOB_LIST, jobs,
                                 sizeof(jobs), nullptr, nullptr)) {
    throw std::runtime_error("job_list_attribute_failed");
  }
  HANDLE inherited[] = {null_input.get(), write_pipe.get()};
  if (!UpdateProcThreadAttribute(attributes.get(), 0,
                                 PROC_THREAD_ATTRIBUTE_HANDLE_LIST, inherited,
                                 sizeof(inherited), nullptr, nullptr)) {
    throw std::runtime_error("handle_list_attribute_failed");
  }

  STARTUPINFOEXW startup{};
  startup.StartupInfo.cb = sizeof(startup);
  startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
  startup.StartupInfo.hStdInput = null_input.get();
  startup.StartupInfo.hStdOutput = write_pipe.get();
  startup.StartupInfo.hStdError = write_pipe.get();
  startup.lpAttributeList = attributes.get();

  const auto executable = executable_path();
  std::wstring command = quoted(executable) + L" --tree-child " +
                         std::to_wstring(GetCurrentProcessId());
  std::vector<wchar_t> mutable_command(command.begin(), command.end());
  mutable_command.push_back(L'\0');
  PROCESS_INFORMATION process{};
  const DWORD flags = CREATE_SUSPENDED | EXTENDED_STARTUPINFO_PRESENT |
                      CREATE_UNICODE_ENVIRONMENT | CREATE_NO_WINDOW;
  if (!CreateProcessAsUserW(restricted_token.get(), executable.c_str(),
                            mutable_command.data(), nullptr, nullptr, TRUE,
                            flags, environment.data(), nullptr,
                            &startup.StartupInfo, &process)) {
    throw std::runtime_error("tree_root_create_failed");
  }
  unique_handle root_thread(process.hThread);
  tree.root_process.reset(process.hProcess);
  tree.root = process_identity_for(tree.root_process.get(), process.dwProcessId);
  write_pipe.reset();
  null_input.reset();

  BOOL assigned = FALSE;
  if (!IsProcessInJob(tree.root_process.get(), tree.job.get(), &assigned) ||
      !assigned) {
    TerminateJobObject(tree.job.get(), kAuditExitCode);
    throw std::runtime_error("tree_root_not_bound");
  }
  tree.root_bound_to_job = true;
  const auto root_security = query_process_security(tree.root_process.get());
  tree.restricted_token = root_security.restricted_policy();
  tree.low_integrity = root_security.low_integrity;
  if (!tree.restricted_token || !tree.low_integrity) {
    TerminateJobObject(tree.job.get(), kAuditExitCode);
    throw std::runtime_error("tree_root_token_boundary_failed");
  }
  if (ResumeThread(root_thread.get()) == static_cast<DWORD>(-1)) {
    TerminateJobObject(tree.job.get(), kAuditExitCode);
    throw std::runtime_error("tree_root_resume_failed");
  }

  const std::string ready = read_ready_line(read_pipe.get(), tree.root_process.get());
  if (ready == "FAILED leaf_create_failed") {
    TerminateJobObject(tree.job.get(), kAuditExitCode);
    throw std::runtime_error("tree_leaf_create_failed");
  }
  if (ready == "FAILED tree_child_exception") {
    TerminateJobObject(tree.job.get(), kAuditExitCode);
    throw std::runtime_error("tree_child_exception");
  }
  std::istringstream parsed(ready);
  std::string marker;
  int blocked = 0;
  int broker_duplication_blocked = 0;
  int broker_termination_allowed = 0;
  int restricted = 0;
  int low_integrity = 0;
  int environment_allowlisted = 0;
  std::string trailing;
  if (!(parsed >> marker >> tree.leaf.pid >> blocked >>
        broker_duplication_blocked >> broker_termination_allowed >>
        restricted >> low_integrity >> environment_allowlisted)) {
    TerminateJobObject(tree.job.get(), kAuditExitCode);
    throw std::runtime_error("tree_ready_fields_missing");
  }
  if (marker != "READY" || tree.leaf.pid == 0 ||
      (blocked != 0 && blocked != 1) ||
      (broker_duplication_blocked != 0 && broker_duplication_blocked != 1) ||
      (broker_termination_allowed != 0 && broker_termination_allowed != 1) ||
      (restricted != 0 && restricted != 1) ||
      (low_integrity != 0 && low_integrity != 1) ||
      (environment_allowlisted != 0 && environment_allowlisted != 1)) {
    TerminateJobObject(tree.job.get(), kAuditExitCode);
    throw std::runtime_error("tree_ready_field_invalid");
  }
  if (parsed >> trailing) {
    TerminateJobObject(tree.job.get(), kAuditExitCode);
    throw std::runtime_error("tree_ready_trailing_data");
  }
  tree.breakaway_blocked = blocked == 1;
  tree.broker_handle_duplication_blocked = broker_duplication_blocked == 1;
  tree.same_user_broker_termination_allowed = broker_termination_allowed == 1;
  tree.restricted_token = tree.restricted_token && restricted == 1;
  tree.low_integrity = tree.low_integrity && low_integrity == 1;
  tree.environment_allowlisted = environment_allowlisted == 1;
  if (!tree.breakaway_blocked) {
    TerminateJobObject(tree.job.get(), kAuditExitCode);
    throw std::runtime_error("breakaway_not_blocked");
  }
  if (!tree.broker_handle_duplication_blocked) {
    TerminateJobObject(tree.job.get(), kAuditExitCode);
    throw std::runtime_error("broker_handle_duplication_not_blocked");
  }
  if (!tree.same_user_broker_termination_allowed) {
    TerminateJobObject(tree.job.get(), kAuditExitCode);
    throw std::runtime_error("same_user_termination_limit_not_observed");
  }
  if (!tree.restricted_token || !tree.low_integrity) {
    TerminateJobObject(tree.job.get(), kAuditExitCode);
    throw std::runtime_error("tree_child_token_boundary_failed");
  }
  if (!tree.environment_allowlisted) {
    TerminateJobObject(tree.job.get(), kAuditExitCode);
    throw std::runtime_error("tree_child_environment_boundary_failed");
  }
  auto leaf_process = open_process(
      tree.leaf.pid,
      SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_TERMINATE);
  if (!leaf_process) {
    TerminateJobObject(tree.job.get(), kAuditExitCode);
    throw std::runtime_error("tree_leaf_open_failed");
  }
  tree.leaf = process_identity_for(leaf_process.get(), tree.leaf.pid);

  std::vector<DWORD> pids;
  const auto process_list_deadline = GetTickCount64() + 2'000;
  do {
    pids = job_process_ids(tree.job.get());
    const bool root_present =
        std::find(pids.begin(), pids.end(), tree.root.pid) != pids.end();
    const bool leaf_present =
        std::find(pids.begin(), pids.end(), tree.leaf.pid) != pids.end();
    if (root_present && leaf_present) {
      tree.process_list_contains_tree = true;
      break;
    }
    Sleep(10);
  } while (GetTickCount64() < process_list_deadline);
  if (!tree.process_list_contains_tree) {
    TerminateJobObject(tree.job.get(), kAuditExitCode);
    throw std::runtime_error("tree_process_list_missing_member");
  }
  for (const DWORD pid : pids) {
    auto member_process = open_process(pid, PROCESS_QUERY_LIMITED_INFORMATION);
    if (!member_process) {
      TerminateJobObject(tree.job.get(), kAuditExitCode);
      throw std::runtime_error("tree_process_identity_open_failed");
    }
    tree.job_processes.push_back(
        process_identity_for(member_process.get(), pid));
  }
  return tree;
}

audit_result audit_terminate_job() {
  audit_result result;
  result.failure_code = "terminate_audit_failed";
  try {
    auto tree = spawn_tree();
    result.job_list_bound_at_creation =
        tree.root_bound_to_job && tree.process_list_contains_tree;
    result.breakaway_blocked = tree.breakaway_blocked;
    result.broker_handle_duplication_blocked =
        tree.broker_handle_duplication_blocked;
    result.same_user_broker_termination_allowed =
        tree.same_user_broker_termination_allowed;
    result.restricted_token = tree.restricted_token;
    result.low_integrity = tree.low_integrity;
    result.environment_allowlisted = tree.environment_allowlisted;
    auto processes = open_job_process_handles(tree.job_processes);
    if (!TerminateJobObject(tree.job.get(), kAuditExitCode)) {
      throw std::runtime_error("terminate_job_failed");
    }
    result.terminate_job_verified =
        wait_for_all_exits(processes) && wait_for_job_empty(tree.job.get());
    result.success = result.job_list_bound_at_creation &&
                     result.breakaway_blocked &&
                     result.broker_handle_duplication_blocked &&
                     result.same_user_broker_termination_allowed &&
                     result.restricted_token && result.low_integrity &&
                     result.environment_allowlisted &&
                     result.terminate_job_verified;
    result.failure_code = result.success ? "none" : "terminate_audit_incomplete";
  } catch (const std::exception& error) {
    result.success = false;
    result.failure_code = error.what();
  } catch (...) {
    result.success = false;
    result.failure_code = "terminate_audit_unknown";
  }
  return result;
}

audit_result audit_kill_on_close() {
  audit_result result;
  result.failure_code = "close_audit_failed";
  try {
    auto tree = spawn_tree();
    result.job_list_bound_at_creation =
        tree.root_bound_to_job && tree.process_list_contains_tree;
    result.breakaway_blocked = tree.breakaway_blocked;
    result.broker_handle_duplication_blocked =
        tree.broker_handle_duplication_blocked;
    result.same_user_broker_termination_allowed =
        tree.same_user_broker_termination_allowed;
    result.restricted_token = tree.restricted_token;
    result.low_integrity = tree.low_integrity;
    result.environment_allowlisted = tree.environment_allowlisted;
    auto processes = open_job_process_handles(tree.job_processes);
    tree.job.reset();
    result.kill_on_job_close_verified = wait_for_all_exits(processes);
    result.success = result.job_list_bound_at_creation &&
                     result.breakaway_blocked &&
                     result.broker_handle_duplication_blocked &&
                     result.same_user_broker_termination_allowed &&
                     result.restricted_token && result.low_integrity &&
                     result.environment_allowlisted &&
                     result.kill_on_job_close_verified;
    result.failure_code = result.success ? "none" : "close_audit_incomplete";
  } catch (const std::exception& error) {
    result.success = false;
    result.failure_code = error.what();
  } catch (...) {
    result.success = false;
    result.failure_code = "close_audit_unknown";
  }
  return result;
}

int run_self_test() {
  const audit_result terminate = audit_terminate_job();
  const audit_result close = audit_kill_on_close();
  const bool success = terminate.success && close.success;
  std::cout << "{\"schemaVersion\":1,\"mode\":\"self-test\","
            << "\"implementationKind\":\"native-prototype\","
            << "\"productionReady\":false,"
            << "\"jobListBoundAtCreation\":"
            << (terminate.job_list_bound_at_creation &&
                        close.job_list_bound_at_creation
                    ? "true"
                    : "false")
            << ",\"breakawayBlocked\":"
            << (terminate.breakaway_blocked && close.breakaway_blocked
                    ? "true"
                    : "false")
            << ",\"brokerHandleDuplicationBlocked\":"
            << (terminate.broker_handle_duplication_blocked &&
                        close.broker_handle_duplication_blocked
                    ? "true"
                    : "false")
            << ",\"sameUserBrokerTerminationAllowed\":"
            << (terminate.same_user_broker_termination_allowed &&
                        close.same_user_broker_termination_allowed
                    ? "true"
                    : "false")
            << ",\"restrictedToken\":"
            << (terminate.restricted_token && close.restricted_token ? "true"
                                                                      : "false")
            << ",\"lowIntegrity\":"
            << (terminate.low_integrity && close.low_integrity ? "true"
                                                                : "false")
            << ",\"environmentAllowlisted\":"
            << (terminate.environment_allowlisted &&
                        close.environment_allowlisted
                    ? "true"
                    : "false")
            << ",\"terminateJobVerified\":"
            << (terminate.terminate_job_verified ? "true" : "false")
            << ",\"killOnJobCloseVerified\":"
            << (close.kill_on_job_close_verified ? "true" : "false")
            << ",\"terminateFailureCode\":\"" << terminate.failure_code
            << "\",\"closeFailureCode\":\"" << close.failure_code << "\""
            << ",\"success\":" << (success ? "true" : "false")
            << "}\n";
  return success ? 0 : 1;
}

int run_hold_job() {
  try {
    auto tree = spawn_tree();
    std::cout << "{\"schemaVersion\":1,\"event\":\"ready\","
              << "\"implementationKind\":\"native-prototype\","
              << "\"productionReady\":false,\"rootPid\":" << tree.root.pid
              << ",\"rootCreationTime\":\"" << tree.root.creation_time
              << "\",\"leafPid\":" << tree.leaf.pid
              << ",\"leafCreationTime\":\"" << tree.leaf.creation_time
              << "\",\"breakawayBlocked\":"
              << (tree.breakaway_blocked ? "true" : "false")
              << ",\"brokerHandleDuplicationBlocked\":"
              << (tree.broker_handle_duplication_blocked ? "true" : "false")
              << ",\"sameUserBrokerTerminationAllowed\":"
              << (tree.same_user_broker_termination_allowed ? "true"
                                                            : "false")
              << ",\"restrictedToken\":"
              << (tree.restricted_token ? "true" : "false")
              << ",\"lowIntegrity\":"
              << (tree.low_integrity ? "true" : "false")
              << ",\"environmentAllowlisted\":"
              << (tree.environment_allowlisted ? "true" : "false")
              << ",\"processes\":[";
    for (std::size_t index = 0; index < tree.job_processes.size(); ++index) {
      if (index != 0) std::cout << ",";
      const auto& process = tree.job_processes[index];
      std::cout << "{\"pid\":" << process.pid << ",\"creationTime\":\""
                << process.creation_time << "\"}";
    }
    std::cout << "]}\n" << std::flush;
    Sleep(INFINITE);
    return 1;
  } catch (...) {
    std::cout << "{\"schemaVersion\":1,\"event\":\"failed\","
                 "\"code\":\"hold_job_failed\"}\n";
    return 1;
  }
}

int run_leaf() {
  Sleep(INFINITE);
  return 0;
}

int run_service_pipe_child() {
  unique_handle pipe(CreateFileW(
      kInstalledBrokerPipe, GENERIC_READ | GENERIC_WRITE, 0, nullptr,
      OPEN_EXISTING,
      FILE_ATTRIBUTE_NORMAL | SECURITY_SQOS_PRESENT | SECURITY_IMPERSONATION,
      nullptr));
  std::cout << (pipe ? "OPENED\n" : "DENIED\n") << std::flush;
  return pipe ? 2 : 0;
}

int run_service_pipe_boundary_test() {
  try {
    auto restricted_token = create_restricted_token();
    auto environment = safe_environment_block();
    SECURITY_ATTRIBUTES inheritable{sizeof(SECURITY_ATTRIBUTES), nullptr,
                                    TRUE};
    HANDLE read_raw = nullptr;
    HANDLE write_raw = nullptr;
    if (!CreatePipe(&read_raw, &write_raw, &inheritable, 0)) return 1;
    unique_handle read_pipe(read_raw);
    unique_handle write_pipe(write_raw);
    if (!SetHandleInformation(read_pipe.get(), HANDLE_FLAG_INHERIT, 0)) {
      return 1;
    }
    STARTUPINFOW startup{};
    startup.cb = sizeof(startup);
    startup.dwFlags = STARTF_USESTDHANDLES;
    startup.hStdInput = GetStdHandle(STD_INPUT_HANDLE);
    startup.hStdOutput = write_pipe.get();
    startup.hStdError = write_pipe.get();
    const std::wstring executable = executable_path();
    std::wstring command =
        quoted(executable) + L" --service-pipe-child";
    std::vector<wchar_t> mutable_command(command.begin(), command.end());
    mutable_command.push_back(L'\0');
    PROCESS_INFORMATION process{};
    if (!CreateProcessAsUserW(
            restricted_token.get(), executable.c_str(),
            mutable_command.data(), nullptr, nullptr, TRUE,
            CREATE_UNICODE_ENVIRONMENT | CREATE_NO_WINDOW,
            environment.data(), nullptr, &startup, &process)) {
      return 1;
    }
    unique_handle child_process(process.hProcess);
    unique_handle child_thread(process.hThread);
    write_pipe.reset();
    const std::string result =
        read_ready_line(read_pipe.get(), child_process.get());
    const DWORD wait = WaitForSingleObject(child_process.get(),
                                           kExitTimeoutMs);
    DWORD exit_code = 1;
    if (wait != WAIT_OBJECT_0 ||
        !GetExitCodeProcess(child_process.get(), &exit_code)) {
      TerminateProcess(child_process.get(), kAuditExitCode);
      return 1;
    }
    const bool blocked = result == "DENIED" && exit_code == 0;
    std::cout << "{\"schemaVersion\":1,"
                 "\"mode\":\"service-pipe-boundary\","
                 "\"restrictedToken\":true,\"lowIntegrity\":true,"
                 "\"pipeAccessBlocked\":"
              << (blocked ? "true" : "false")
              << ",\"productionReady\":false,"
                 "\"realProviderCalls\":0}\n";
    return blocked ? 0 : 2;
  } catch (...) {
    return 1;
  }
}

int run_service_process_child(DWORD broker_pid) {
  const bool terminate_blocked =
      !open_process(broker_pid, PROCESS_TERMINATE);
  const bool duplicate_blocked =
      !open_process(broker_pid, PROCESS_DUP_HANDLE);
  const bool blocked = terminate_blocked && duplicate_blocked;
  std::cout << (blocked ? "DENIED\n" : "OPENED\n") << std::flush;
  return blocked ? 0 : 2;
}

int run_service_process_boundary_test() {
  try {
    unique_handle pipe(CreateFileW(
        kInstalledBrokerPipe, GENERIC_READ | GENERIC_WRITE, 0, nullptr,
        OPEN_EXISTING,
        FILE_ATTRIBUTE_NORMAL | SECURITY_SQOS_PRESENT |
            SECURITY_IMPERSONATION,
        nullptr));
    DWORD broker_pid = 0;
    if (!pipe ||
        !GetNamedPipeServerProcessId(pipe.get(), &broker_pid) ||
        broker_pid == 0) {
      return 1;
    }
    pipe.reset();
    auto restricted_token = create_restricted_token();
    auto environment = safe_environment_block();
    SECURITY_ATTRIBUTES inheritable{sizeof(SECURITY_ATTRIBUTES), nullptr,
                                    TRUE};
    HANDLE read_raw = nullptr;
    HANDLE write_raw = nullptr;
    if (!CreatePipe(&read_raw, &write_raw, &inheritable, 0)) return 1;
    unique_handle read_pipe(read_raw);
    unique_handle write_pipe(write_raw);
    if (!SetHandleInformation(read_pipe.get(), HANDLE_FLAG_INHERIT, 0)) {
      return 1;
    }
    STARTUPINFOW startup{};
    startup.cb = sizeof(startup);
    startup.dwFlags = STARTF_USESTDHANDLES;
    startup.hStdInput = GetStdHandle(STD_INPUT_HANDLE);
    startup.hStdOutput = write_pipe.get();
    startup.hStdError = write_pipe.get();
    const std::wstring executable = executable_path();
    std::wstring command = quoted(executable) +
                           L" --service-process-child " +
                           std::to_wstring(broker_pid);
    std::vector<wchar_t> mutable_command(command.begin(), command.end());
    mutable_command.push_back(L'\0');
    PROCESS_INFORMATION process{};
    if (!CreateProcessAsUserW(
            restricted_token.get(), executable.c_str(),
            mutable_command.data(), nullptr, nullptr, TRUE,
            CREATE_UNICODE_ENVIRONMENT | CREATE_NO_WINDOW,
            environment.data(), nullptr, &startup, &process)) {
      return 1;
    }
    unique_handle child_process(process.hProcess);
    unique_handle child_thread(process.hThread);
    write_pipe.reset();
    const std::string result =
        read_ready_line(read_pipe.get(), child_process.get());
    const DWORD wait =
        WaitForSingleObject(child_process.get(), kExitTimeoutMs);
    DWORD exit_code = 1;
    if (wait != WAIT_OBJECT_0 ||
        !GetExitCodeProcess(child_process.get(), &exit_code)) {
      TerminateProcess(child_process.get(), kAuditExitCode);
      return 1;
    }
    const bool blocked = result == "DENIED" && exit_code == 0;
    std::cout << "{\"schemaVersion\":1,"
                 "\"mode\":\"service-process-boundary\","
                 "\"restrictedToken\":true,\"lowIntegrity\":true,"
                 "\"terminateBlocked\":"
              << (blocked ? "true" : "false")
              << ",\"duplicateHandleBlocked\":"
              << (blocked ? "true" : "false")
              << ",\"productionReady\":false,"
                 "\"realProviderCalls\":0}\n";
    return blocked ? 0 : 2;
  } catch (...) {
    return 1;
  }
}

int run_codex_token_test(bool authentication, bool restricted,
                         bool low_integrity) {
  try {
    constexpr wchar_t kCodexExecutable[] =
        L"C:\\Program Files\\Ari Runtime Broker\\bundles\\"
        L"codex-0.144.4-win32-x64\\bin\\codex.exe";
    if (GetFileAttributesW(kCodexExecutable) == INVALID_FILE_ATTRIBUTES) {
      throw std::runtime_error("codex_bundle_unavailable");
    }
    unique_handle restricted_token;
    if (restricted) {
      restricted_token = create_restricted_token(low_integrity);
    }
    auto environment = safe_codex_auth_environment_block();
    SECURITY_ATTRIBUTES inheritable{sizeof(SECURITY_ATTRIBUTES), nullptr,
                                    TRUE};
    HANDLE read_raw = nullptr;
    HANDLE write_raw = nullptr;
    if (!CreatePipe(&read_raw, &write_raw, &inheritable, 0)) {
      throw std::runtime_error("codex_pipe_create_failed");
    }
    unique_handle read_pipe(read_raw);
    unique_handle write_pipe(write_raw);
    if (!SetHandleInformation(read_pipe.get(), HANDLE_FLAG_INHERIT, 0)) {
      throw std::runtime_error("codex_pipe_protect_failed");
    }
    STARTUPINFOW startup{};
    startup.cb = sizeof(startup);
    startup.dwFlags = STARTF_USESTDHANDLES;
    startup.hStdInput = GetStdHandle(STD_INPUT_HANDLE);
    startup.hStdOutput = write_pipe.get();
    startup.hStdError = write_pipe.get();
    std::wstring command = quoted(kCodexExecutable) +
                           (authentication ? L" login status"
                                           : L" --version");
    std::vector<wchar_t> mutable_command(command.begin(), command.end());
    mutable_command.push_back(L'\0');
    PROCESS_INFORMATION process{};
    const BOOL created =
        restricted
            ? CreateProcessAsUserW(
                  restricted_token.get(), kCodexExecutable,
                  mutable_command.data(), nullptr, nullptr, TRUE,
                  CREATE_UNICODE_ENVIRONMENT | CREATE_NO_WINDOW,
                  environment.data(), nullptr, &startup, &process)
            : CreateProcessW(
                  kCodexExecutable, mutable_command.data(), nullptr, nullptr,
                  TRUE, CREATE_UNICODE_ENVIRONMENT | CREATE_NO_WINDOW,
                  environment.data(), nullptr, &startup, &process);
    if (!created) {
      throw std::runtime_error("codex_process_create_failed");
    }
    unique_handle child_process(process.hProcess);
    unique_handle child_thread(process.hThread);
    write_pipe.reset();
    const DWORD wait =
        WaitForSingleObject(child_process.get(), kExitTimeoutMs);
    DWORD exit_code = 1;
    if (wait != WAIT_OBJECT_0 ||
        !GetExitCodeProcess(child_process.get(), &exit_code)) {
      TerminateProcess(child_process.get(), kAuditExitCode);
      throw std::runtime_error("codex_process_wait_failed");
    }
    if (exit_code != 0) {
      if (exit_code == static_cast<DWORD>(0xC0000022L)) {
        throw std::runtime_error("codex_loader_access_denied");
      }
      if (exit_code == 1) {
        throw std::runtime_error("codex_exit_1");
      }
      if (exit_code == 2) {
        throw std::runtime_error("codex_exit_2");
      }
      if (exit_code == 64) {
        throw std::runtime_error("codex_exit_usage");
      }
      throw std::runtime_error(
          "codex_exit_other_" + std::to_string(exit_code));
    }
    DWORD output_available = 0;
    if (!PeekNamedPipe(read_pipe.get(), nullptr, 0, nullptr, &output_available,
                       nullptr) ||
        output_available == 0 || output_available > 1024) {
      throw std::runtime_error("codex_status_unavailable");
    }
    std::vector<char> output(output_available);
    DWORD read = 0;
    if (!ReadFile(read_pipe.get(), output.data(), output_available, &read,
                  nullptr) ||
        read != output_available) {
      SecureZeroMemory(output.data(), output.size());
      throw std::runtime_error("codex_status_read_failed");
    }
    std::string status(output.data(), output.data() + read);
    SecureZeroMemory(output.data(), output.size());
    const std::string expected =
        authentication ? "Logged in using ChatGPT" : "codex-cli 0.144.4";
    bool expected_line_found = false;
    std::size_t offset = 0;
    while (offset <= status.size()) {
      const auto newline = status.find('\n', offset);
      const auto length =
          (newline == std::string::npos ? status.size() : newline) - offset;
      std::string line = status.substr(offset, length);
      if (!line.empty() && line.back() == '\r') line.pop_back();
      expected_line_found =
          expected_line_found || line == expected;
      SecureZeroMemory(line.data(), line.size());
      if (newline == std::string::npos) break;
      offset = newline + 1;
    }
    SecureZeroMemory(status.data(), status.size());
    const bool check_available = expected_line_found && exit_code == 0;
    std::cout << "{\"schemaVersion\":1,"
                 "\"mode\":\""
              << (restricted ? "restricted-" : "current-")
              << (authentication ? "codex-auth" : "codex-runtime")
              << "\"," 
                 "\"restrictedToken\":"
              << (restricted ? "true" : "false")
              << ",\"lowIntegrity\":"
              << (low_integrity ? "true" : "false")
              << ","
                 "\"checkAvailable\":"
              << (check_available ? "true" : "false")
              << ",\"credentialMaterialExposed\":false,"
                 "\"productionReady\":false,"
                 "\"realProviderCalls\":0}\n";
    return check_available ? 0 : 2;
  } catch (const std::exception& error) {
    std::cout << "{\"schemaVersion\":1,"
                 "\"mode\":\""
              << (restricted ? "restricted-" : "current-")
              << (authentication ? "codex-auth" : "codex-runtime")
              << "\"," 
                 "\"restrictedToken\":"
              << (restricted ? "true" : "false")
              << ",\"lowIntegrity\":"
              << (low_integrity ? "true" : "false")
              << ","
                 "\"checkAvailable\":false,"
                 "\"credentialMaterialExposed\":false,"
                 "\"failureCode\":\""
              << error.what()
              << "\",\"productionReady\":false,"
                 "\"realProviderCalls\":0}\n";
    return 1;
  } catch (...) {
    std::cout << "{\"schemaVersion\":1,"
                 "\"mode\":\""
              << (restricted ? "restricted-" : "current-")
              << (authentication ? "codex-auth" : "codex-runtime")
              << "\"," 
                 "\"restrictedToken\":"
              << (restricted ? "true" : "false")
              << ",\"lowIntegrity\":"
              << (low_integrity ? "true" : "false")
              << ","
                 "\"checkAvailable\":false,"
                 "\"credentialMaterialExposed\":false,"
                 "\"failureCode\":\"codex_auth_unknown\","
                 "\"productionReady\":false,"
                 "\"realProviderCalls\":0}\n";
    return 1;
  }
}

struct bounded_pipe_capture {
  std::vector<char> bytes;
  bool overflow = false;
  bool read_failed = false;
};

void read_pipe_bounded(HANDLE pipe, bounded_pipe_capture& result) {
  std::array<char, 4096> chunk{};
  for (;;) {
    DWORD read = 0;
    if (!ReadFile(pipe, chunk.data(), static_cast<DWORD>(chunk.size()), &read,
                  nullptr)) {
      if (GetLastError() != ERROR_BROKEN_PIPE) result.read_failed = true;
      break;
    }
    if (read == 0) break;
    if (result.bytes.size() + read <= kMaximumCanaryOutputBytes) {
      result.bytes.insert(result.bytes.end(), chunk.data(),
                          chunk.data() + read);
    } else {
      result.overflow = true;
    }
    SecureZeroMemory(chunk.data(), chunk.size());
  }
  SecureZeroMemory(chunk.data(), chunk.size());
}

std::uint64_t json_unsigned_value(std::string_view text,
                                  std::string_view key) {
  const auto key_offset = text.rfind(key);
  if (key_offset == std::string_view::npos) return 0;
  std::size_t cursor = key_offset + key.size();
  while (cursor < text.size() &&
         (text[cursor] == ' ' || text[cursor] == '\t')) {
    ++cursor;
  }
  std::uint64_t result = 0;
  bool found = false;
  while (cursor < text.size() && text[cursor] >= '0' &&
         text[cursor] <= '9') {
    found = true;
    const auto digit = static_cast<std::uint64_t>(text[cursor] - '0');
    if (result > (std::numeric_limits<std::uint64_t>::max() - digit) / 10) {
      return 0;
    }
    result = result * 10 + digit;
    ++cursor;
  }
  return found ? result : 0;
}

int run_restricted_codex_read_only_canary(bool low_integrity) {
  bounded_pipe_capture stdout_capture;
  bounded_pipe_capture stderr_capture;
  std::wstring isolated_workspace;
  try {
    constexpr wchar_t kCodexExecutable[] =
        L"C:\\Program Files\\Ari Runtime Broker\\bundles\\"
        L"codex-0.144.4-win32-x64\\bin\\codex.exe";
    constexpr std::string_view kExpected =
        "ARI_CODEX_READ_ONLY_CANARY_OK";
    if (GetFileAttributesW(kCodexExecutable) == INVALID_FILE_ATTRIBUTES) {
      throw std::runtime_error("codex_bundle_unavailable");
    }

    auto restricted_token = create_restricted_token(low_integrity);
    auto environment = safe_codex_auth_environment_block();
    auto job = create_job();
    isolated_workspace =
        L"C:\\tmp\\ari-codex-canary-" +
        std::to_wstring(GetCurrentProcessId()) + L"-" +
        std::to_wstring(GetTickCount64());
    if (!CreateDirectoryW(isolated_workspace.c_str(), nullptr)) {
      throw std::runtime_error("canary_workspace_create_failed");
    }
    SECURITY_ATTRIBUTES inheritable{sizeof(SECURITY_ATTRIBUTES), nullptr,
                                    TRUE};
    HANDLE stdin_read_raw = nullptr;
    HANDLE stdin_write_raw = nullptr;
    HANDLE stdout_read_raw = nullptr;
    HANDLE stdout_write_raw = nullptr;
    HANDLE stderr_read_raw = nullptr;
    HANDLE stderr_write_raw = nullptr;
    if (!CreatePipe(&stdin_read_raw, &stdin_write_raw, &inheritable, 0) ||
        !CreatePipe(&stdout_read_raw, &stdout_write_raw, &inheritable, 0) ||
        !CreatePipe(&stderr_read_raw, &stderr_write_raw, &inheritable, 0)) {
      throw std::runtime_error("canary_pipe_create_failed");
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
      throw std::runtime_error("canary_pipe_protect_failed");
    }

    attribute_list attributes(2);
    HANDLE job_handle = job.get();
    if (!UpdateProcThreadAttribute(
            attributes.get(), 0, PROC_THREAD_ATTRIBUTE_JOB_LIST, &job_handle,
            sizeof(job_handle), nullptr, nullptr)) {
      throw std::runtime_error("canary_job_attribute_failed");
    }
    std::array<HANDLE, 3> inherited_handles{
        stdin_read.get(), stdout_write.get(), stderr_write.get()};
    if (!UpdateProcThreadAttribute(
            attributes.get(), 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
            inherited_handles.data(),
            sizeof(HANDLE) * inherited_handles.size(), nullptr, nullptr)) {
      throw std::runtime_error("canary_handle_attribute_failed");
    }

    STARTUPINFOEXW startup{};
    startup.StartupInfo.cb = sizeof(startup);
    startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
    startup.StartupInfo.hStdInput = stdin_read.get();
    startup.StartupInfo.hStdOutput = stdout_write.get();
    startup.StartupInfo.hStdError = stderr_write.get();
    startup.lpAttributeList = attributes.get();
    std::wstring command =
        quoted(kCodexExecutable) +
        L" exec --json --ephemeral --ignore-user-config --ignore-rules"
        L" --skip-git-repo-check"
        L" --model gpt-5.6-terra --sandbox read-only"
        L" -c approval_policy=\"never\""
        L" -c model_reasoning_effort=\"low\""
        L" -c web_search=\"disabled\" -";
    std::vector<wchar_t> mutable_command(command.begin(), command.end());
    mutable_command.push_back(L'\0');
    PROCESS_INFORMATION process{};
    const DWORD flags = CREATE_SUSPENDED | CREATE_UNICODE_ENVIRONMENT |
                        CREATE_NO_WINDOW | EXTENDED_STARTUPINFO_PRESENT;
    if (!CreateProcessAsUserW(
            restricted_token.get(), kCodexExecutable, mutable_command.data(),
            nullptr, nullptr, TRUE, flags, environment.data(),
            isolated_workspace.c_str(), &startup.StartupInfo, &process)) {
      throw std::runtime_error("canary_process_create_failed");
    }
    unique_handle child_process(process.hProcess);
    unique_handle child_thread(process.hThread);
    stdin_read.reset();
    stdout_write.reset();
    stderr_write.reset();

    std::thread stdout_reader([&stdout_read, &stdout_capture]() {
      read_pipe_bounded(stdout_read.get(), stdout_capture);
    });
    std::thread stderr_reader([&stderr_read, &stderr_capture]() {
      read_pipe_bounded(stderr_read.get(), stderr_capture);
    });

    std::vector<char> prompt;
    const std::string prompt_text =
        "Reply with exactly ARI_CODEX_READ_ONLY_CANARY_OK. Do not use tools.";
    prompt.assign(prompt_text.begin(), prompt_text.end());
    DWORD prompt_written = 0;
    const bool prompt_sent =
        WriteFile(stdin_write.get(), prompt.data(),
                  static_cast<DWORD>(prompt.size()), &prompt_written,
                  nullptr) &&
        prompt_written == prompt.size();
    SecureZeroMemory(prompt.data(), prompt.size());
    stdin_write.reset();
    if (!prompt_sent ||
        ResumeThread(child_thread.get()) == static_cast<DWORD>(-1)) {
      TerminateJobObject(job.get(), kAuditExitCode);
      stdout_reader.join();
      stderr_reader.join();
      throw std::runtime_error("canary_start_failed");
    }
    child_thread.reset();

    const DWORD wait =
        WaitForSingleObject(child_process.get(), kCanaryTimeoutMs);
    DWORD exit_code = 1;
    if (wait != WAIT_OBJECT_0 ||
        !GetExitCodeProcess(child_process.get(), &exit_code)) {
      TerminateJobObject(job.get(), kAuditExitCode);
      WaitForSingleObject(child_process.get(), kExitTimeoutMs);
      stdout_reader.join();
      stderr_reader.join();
      throw std::runtime_error("canary_timeout");
    }
    stdout_reader.join();
    stderr_reader.join();

    const std::string_view jsonl(stdout_capture.bytes.data(),
                                 stdout_capture.bytes.size());
    const bool terminal_event =
        jsonl.find("\"type\":\"turn.completed\"") !=
        std::string_view::npos;
    const bool error_event =
        jsonl.find("\"type\":\"error\"") != std::string_view::npos ||
        jsonl.find("\"type\":\"turn.failed\"") !=
            std::string_view::npos;
    const bool expected_message =
        jsonl.find(kExpected) != std::string_view::npos;
    const auto input_tokens =
        json_unsigned_value(jsonl, "\"input_tokens\":");
    const auto cached_input_tokens =
        json_unsigned_value(jsonl, "\"cached_input_tokens\":");
    const auto output_tokens =
        json_unsigned_value(jsonl, "\"output_tokens\":");
    const auto reasoning_output_tokens =
        json_unsigned_value(jsonl, "\"reasoning_output_tokens\":");
    const std::string_view stderr_text(stderr_capture.bytes.data(),
                                       stderr_capture.bytes.size());
    std::string_view failure_category = "none";
    if (stderr_text.find("unexpected argument") != std::string_view::npos ||
        stderr_text.find("invalid value") != std::string_view::npos ||
        stderr_text.find("Usage:") != std::string_view::npos) {
      failure_category = "cli-usage";
    } else if (stderr_text.find("Access is denied") !=
                   std::string_view::npos ||
               stderr_text.find("Permission denied") !=
                   std::string_view::npos ||
               stderr_text.find("os error 5") != std::string_view::npos) {
      failure_category = "filesystem-access";
    } else if (stderr_text.find("not logged in") != std::string_view::npos ||
               stderr_text.find("Login required") !=
                   std::string_view::npos) {
      failure_category = "authentication";
    } else if (stderr_text.find("timed out") != std::string_view::npos ||
               stderr_text.find("connection") != std::string_view::npos ||
               stderr_text.find("network") != std::string_view::npos) {
      failure_category = "network";
    } else if (!stderr_text.empty()) {
      failure_category = "unclassified";
    }
    const bool passed =
        exit_code == 0 && terminal_event && expected_message &&
        !stdout_capture.overflow && !stdout_capture.read_failed &&
        !stderr_capture.overflow && !stderr_capture.read_failed &&
        input_tokens > 0 && output_tokens > 0;
    SecureZeroMemory(stdout_capture.bytes.data(),
                     stdout_capture.bytes.size());
    SecureZeroMemory(stderr_capture.bytes.data(),
                     stderr_capture.bytes.size());
    const bool workspace_removed =
        RemoveDirectoryW(isolated_workspace.c_str()) != FALSE;
    std::cout
        << "{\"schemaVersion\":1,\"mode\":\"restricted-codex-read-only-canary\","
           "\"restrictedToken\":true,\"lowIntegrity\":"
        << (low_integrity ? "true" : "false")
        << ","
           "\"sandbox\":\"read-only\",\"approvalPolicy\":\"never\","
           "\"workspaceContext\":\"empty-isolated\","
           "\"workspaceRemoved\":"
        << (workspace_removed ? "true" : "false")
        << ","
           "\"model\":\"gpt-5.6-terra\",\"reasoning\":\"low\","
           "\"jsonlTerminalObserved\":"
        << (terminal_event ? "true" : "false")
        << ",\"jsonlErrorObserved\":"
        << (error_event ? "true" : "false")
        << ",\"expectedMessageObserved\":"
        << (expected_message ? "true" : "false")
        << ",\"exitCode\":" << exit_code
        << ",\"failureCategory\":\""
        << (passed ? std::string_view("none") : failure_category) << "\""
        << ",\"inputTokens\":" << input_tokens
        << ",\"cachedInputTokens\":" << cached_input_tokens
        << ",\"outputTokens\":" << output_tokens
        << ",\"reasoningOutputTokens\":" << reasoning_output_tokens
        << ",\"credentialMaterialExposed\":false,"
           "\"runtimeLaunchEnabled\":false,\"productionReady\":false,"
           "\"providerAttempted\":true,\"realProviderCalls\":"
        << (input_tokens > 0 ? 1 : 0)
        << ",\"canaryPassed\":"
        << (passed ? "true" : "false") << "}\n";
    return passed ? 0 : 2;
  } catch (const std::exception& error) {
    SecureZeroMemory(stdout_capture.bytes.data(),
                     stdout_capture.bytes.size());
    SecureZeroMemory(stderr_capture.bytes.data(),
                     stderr_capture.bytes.size());
    if (!isolated_workspace.empty()) {
      RemoveDirectoryW(isolated_workspace.c_str());
    }
    std::cout
        << "{\"schemaVersion\":1,\"mode\":\"restricted-codex-read-only-canary\","
           "\"credentialMaterialExposed\":false,"
           "\"runtimeLaunchEnabled\":false,\"productionReady\":false,"
           "\"realProviderCalls\":0,\"canaryPassed\":false,"
           "\"failureCode\":\""
        << error.what() << "\"}\n";
    return 1;
  }
}

int run_tree_child(DWORD broker_pid) {
  const auto executable = executable_path();
  auto environment = safe_environment_block();
  std::wstring command = quoted(executable) + L" --leaf-child";
  std::vector<wchar_t> mutable_command(command.begin(), command.end());
  mutable_command.push_back(L'\0');
  STARTUPINFOW startup{};
  startup.cb = sizeof(startup);
  PROCESS_INFORMATION leaf{};
  if (!CreateProcessW(executable.c_str(), mutable_command.data(), nullptr,
                      nullptr, FALSE,
                      CREATE_UNICODE_ENVIRONMENT | CREATE_NO_WINDOW,
                      environment.data(), nullptr, &startup, &leaf)) {
    std::cout << "FAILED leaf_create_failed\n" << std::flush;
    return 11;
  }
  unique_handle leaf_process(leaf.hProcess);
  unique_handle leaf_thread(leaf.hThread);

  std::wstring escaped_command = quoted(executable) + L" --leaf-child";
  std::vector<wchar_t> escaped_mutable(escaped_command.begin(),
                                       escaped_command.end());
  escaped_mutable.push_back(L'\0');
  PROCESS_INFORMATION escaped{};
  const BOOL escaped_created = CreateProcessW(
      executable.c_str(), escaped_mutable.data(), nullptr, nullptr, FALSE,
      CREATE_BREAKAWAY_FROM_JOB | CREATE_UNICODE_ENVIRONMENT | CREATE_NO_WINDOW,
      environment.data(), nullptr, &startup, &escaped);
  if (escaped_created) {
    unique_handle escaped_process(escaped.hProcess);
    unique_handle escaped_thread(escaped.hThread);
    TerminateProcess(escaped_process.get(), kAuditExitCode);
    WaitForSingleObject(escaped_process.get(), kExitTimeoutMs);
  }
  const auto security = query_process_security(GetCurrentProcess());
  const bool environment_allowlisted = current_environment_is_allowlisted();
  const bool broker_handle_duplication_blocked =
      !open_process(broker_pid, PROCESS_DUP_HANDLE);
  const bool same_user_broker_termination_allowed =
      static_cast<bool>(open_process(broker_pid, PROCESS_TERMINATE));
  std::cout << "READY " << leaf.dwProcessId << " "
            << (escaped_created ? 0 : 1) << " "
            << (broker_handle_duplication_blocked ? 1 : 0) << " "
            << (same_user_broker_termination_allowed ? 1 : 0) << " "
            << (security.restricted_policy() ? 1 : 0) << " "
            << (security.low_integrity ? 1 : 0) << " "
            << (environment_allowlisted ? 1 : 0) << "\n"
            << std::flush;
  Sleep(INFINITE);
  return 0;
}

bool terminate_exact_process(DWORD pid, std::uint64_t creation_time) {
  auto process = open_process(
      pid, PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_TERMINATE | SYNCHRONIZE);
  if (!process) return GetLastError() == ERROR_INVALID_PARAMETER;
  const auto actual = process_identity_for(process.get(), pid);
  if (actual.creation_time != creation_time) return false;
  if (!TerminateProcess(process.get(), kAuditExitCode)) return false;
  return wait_for_exit(process.get());
}

bool parse_unsigned(const wchar_t* value, std::uint64_t* output) {
  if (!value || !*value) return false;
  wchar_t* end = nullptr;
  errno = 0;
  const unsigned long long parsed = wcstoull(value, &end, 10);
  if (errno != 0 || !end || *end != L'\0') return false;
  *output = static_cast<std::uint64_t>(parsed);
  return true;
}

int run_cleanup(int argc, wchar_t** argv) {
  if (argc < 4 || argc > 2 + static_cast<int>(kMaximumJobProcesses * 2) ||
      (argc - 2) % 2 != 0) {
    return 64;
  }
  bool success = true;
  for (int index = 2; index < argc; index += 2) {
    std::uint64_t pid = 0;
    std::uint64_t created = 0;
    if (!parse_unsigned(argv[index], &pid) ||
        !parse_unsigned(argv[index + 1], &created) || pid > MAXDWORD ||
        pid == 0) {
      return 64;
    }
    success = terminate_exact_process(static_cast<DWORD>(pid), created) &&
              success;
  }
  std::cout << "{\"schemaVersion\":1,\"mode\":\"cleanup-owned\","
            << "\"success\":" << (success ? "true" : "false")
            << "}\n";
  return success ? 0 : 1;
}

}  // namespace

int wmain(int argc, wchar_t** argv) {
  SetErrorMode(SEM_FAILCRITICALERRORS | SEM_NOGPFAULTERRORBOX |
               SEM_NOOPENFILEERRORBOX);
  if (argc == 2 && std::wstring(argv[1]) == L"--self-test") {
    return run_self_test();
  }
  if (argc == 2 && std::wstring(argv[1]) == L"--hold-job") {
    return run_hold_job();
  }
  if (argc == 3 && std::wstring(argv[1]) == L"--tree-child") {
    std::uint64_t broker_pid = 0;
    if (!parse_unsigned(argv[2], &broker_pid) || broker_pid == 0 ||
        broker_pid > MAXDWORD) {
      return 64;
    }
    try {
      return run_tree_child(static_cast<DWORD>(broker_pid));
    } catch (...) {
      std::cout << "FAILED tree_child_exception\n" << std::flush;
      return 12;
    }
  }
  if (argc == 2 && std::wstring(argv[1]) == L"--leaf-child") {
    return run_leaf();
  }
  if (argc == 2 &&
      std::wstring(argv[1]) == L"--service-pipe-boundary-test") {
    return run_service_pipe_boundary_test();
  }
  if (argc == 2 && std::wstring(argv[1]) == L"--service-pipe-child") {
    return run_service_pipe_child();
  }
  if (argc == 2 &&
      std::wstring(argv[1]) == L"--service-process-boundary-test") {
    return run_service_process_boundary_test();
  }
  if (argc == 3 &&
      std::wstring(argv[1]) == L"--service-process-child") {
    std::uint64_t broker_pid = 0;
    if (!parse_unsigned(argv[2], &broker_pid) || broker_pid == 0 ||
        broker_pid > MAXDWORD) {
      return 64;
    }
    return run_service_process_child(static_cast<DWORD>(broker_pid));
  }
  if (argc == 2 &&
      std::wstring(argv[1]) == L"--restricted-codex-auth-test") {
    return run_codex_token_test(true, true, true);
  }
  if (argc == 2 &&
      std::wstring(argv[1]) == L"--restricted-codex-runtime-test") {
    return run_codex_token_test(false, true, true);
  }
  if (argc == 2 &&
      std::wstring(argv[1]) == L"--restricted-codex-auth-medium-test") {
    return run_codex_token_test(true, true, false);
  }
  if (argc == 2 &&
      std::wstring(argv[1]) == L"--restricted-codex-runtime-medium-test") {
    return run_codex_token_test(false, true, false);
  }
  if (argc == 2 &&
      std::wstring(argv[1]) == L"--current-codex-auth-test") {
    return run_codex_token_test(true, false, false);
  }
  if (argc == 2 &&
      std::wstring(argv[1]) == L"--current-codex-runtime-test") {
    return run_codex_token_test(false, false, false);
  }
  if (argc == 2 &&
      std::wstring(argv[1]) ==
          L"--restricted-codex-read-only-canary") {
    return run_restricted_codex_read_only_canary(true);
  }
  if (argc == 2 &&
      std::wstring(argv[1]) ==
          L"--restricted-codex-read-only-medium-canary") {
    return run_restricted_codex_read_only_canary(false);
  }
  if (argc >= 2 && std::wstring(argv[1]) == L"--cleanup-owned") {
    return run_cleanup(argc, argv);
  }
  std::cout << "{\"schemaVersion\":1,\"code\":\"unsupported_mode\"}\n";
  return 64;
}
