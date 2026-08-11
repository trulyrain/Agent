#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <winhttp.h>

#include <fcntl.h>
#include <io.h>

#include <algorithm>
#include <chrono>
#include <filesystem>
#include <fstream>
#include <iomanip>
#include <initializer_list>
#include <iostream>
#include <optional>
#include <sstream>
#include <string>
#include <string_view>
#include <vector>

#pragma comment(lib, "winhttp.lib")

namespace {

struct check_result {
  std::string id;
  bool passed;
  unsigned long long duration_ms;
};

class winhttp_handle {
 public:
  explicit winhttp_handle(HINTERNET value = nullptr) : value_(value) {}
  ~winhttp_handle() { reset(); }
  winhttp_handle(const winhttp_handle&) = delete;
  winhttp_handle& operator=(const winhttp_handle&) = delete;
  HINTERNET get() const { return value_; }
  explicit operator bool() const { return value_ != nullptr; }
  void reset(HINTERNET value = nullptr) {
    if (value_) WinHttpCloseHandle(value_);
    value_ = value;
  }

 private:
  HINTERNET value_;
};

std::string trim(std::string value) {
  while (!value.empty() &&
         (value.back() == '\r' || value.back() == '\n' ||
          value.back() == ' ' || value.back() == '\t')) {
    value.pop_back();
  }
  const auto first = value.find_first_not_of(" \t\r\n");
  return first == std::string::npos ? std::string{} : value.substr(first);
}

std::optional<std::string> read_text(const std::filesystem::path& path,
                                     std::size_t maximum = 1024 * 1024) {
  std::ifstream stream(path, std::ios::binary);
  if (!stream) return std::nullopt;
  stream.seekg(0, std::ios::end);
  const auto length = stream.tellg();
  if (length < 0 || static_cast<unsigned long long>(length) > maximum) {
    return std::nullopt;
  }
  stream.seekg(0, std::ios::beg);
  std::string value(static_cast<std::size_t>(length), '\0');
  if (!value.empty()) stream.read(value.data(), length);
  if (!stream && !value.empty()) return std::nullopt;
  return value;
}

bool hex_commit(std::string_view value) {
  if (value.size() != 40 && value.size() != 64) return false;
  return std::all_of(value.begin(), value.end(), [](unsigned char item) {
    return (item >= '0' && item <= '9') || (item >= 'a' && item <= 'f');
  });
}

std::optional<std::string> extract_json_string(
    const std::string& line, std::string_view key) {
  const std::string marker = "\"" + std::string(key) + "\":\"";
  const auto start = line.find(marker);
  if (start == std::string::npos) return std::nullopt;
  const auto value_start = start + marker.size();
  const auto end = line.find('"', value_start);
  if (end == std::string::npos || line.find('\\', value_start) < end) {
    return std::nullopt;
  }
  return line.substr(value_start, end - value_start);
}

std::filesystem::path utf8_path(std::string_view value) {
  std::u8string converted;
  converted.reserve(value.size());
  for (unsigned char item : value) {
    converted.push_back(static_cast<char8_t>(item));
  }
  return std::filesystem::path(converted);
}

std::optional<std::filesystem::path> git_directory() {
  std::error_code error;
  const auto dot_git = std::filesystem::current_path(error) / L".git";
  if (error) return std::nullopt;
  if (std::filesystem::is_directory(dot_git, error) && !error) return dot_git;
  error.clear();
  if (!std::filesystem::is_regular_file(dot_git, error) || error) {
    return std::nullopt;
  }
  const auto pointer = read_text(dot_git, 32 * 1024);
  if (!pointer || pointer->rfind("gitdir: ", 0) != 0) return std::nullopt;
  auto target = utf8_path(trim(pointer->substr(8)));
  if (target.is_relative()) target = dot_git.parent_path() / target;
  return std::filesystem::weakly_canonical(target, error);
}

std::optional<std::string> git_head() {
  const auto directory = git_directory();
  if (!directory) return std::nullopt;
  const auto head_value = read_text(*directory / L"HEAD", 32 * 1024);
  if (!head_value) return std::nullopt;
  const auto head = trim(*head_value);
  if (head.rfind("ref: ", 0) != 0) {
    return hex_commit(head) ? std::optional<std::string>(head) : std::nullopt;
  }
  const auto reference = head.substr(5);
  if (reference.empty() || reference.find("..") != std::string::npos ||
      reference.front() == '/' || reference.front() == '\\') {
    return std::nullopt;
  }
  if (const auto loose = read_text(*directory / utf8_path(reference),
                                   32 * 1024)) {
    const auto value = trim(*loose);
    if (hex_commit(value)) return value;
  }
  const auto packed = read_text(*directory / L"packed-refs");
  if (!packed) return std::nullopt;
  std::istringstream lines(*packed);
  std::string line;
  while (std::getline(lines, line)) {
    if (line.empty() || line.front() == '#' || line.front() == '^') continue;
    const auto separator = line.find(' ');
    if (separator == std::string::npos) continue;
    const auto hash = line.substr(0, separator);
    if (line.substr(separator + 1) == reference && hex_commit(hash)) return hash;
  }
  return std::nullopt;
}

bool loopback_http_ok(
    INTERNET_PORT port, const wchar_t* path,
    std::initializer_list<std::string_view> required_markers) {
  winhttp_handle session(WinHttpOpen(
      L"AriDeploymentHealthRunner/1.0", WINHTTP_ACCESS_TYPE_NO_PROXY,
      WINHTTP_NO_PROXY_NAME, WINHTTP_NO_PROXY_BYPASS, 0));
  if (!session) return false;
  WinHttpSetTimeouts(session.get(), 2000, 2000, 3000, 3000);
  winhttp_handle connection(
      WinHttpConnect(session.get(), L"127.0.0.1", port, 0));
  if (!connection) return false;
  winhttp_handle request(WinHttpOpenRequest(
      connection.get(), L"GET", path, nullptr, WINHTTP_NO_REFERER,
      WINHTTP_DEFAULT_ACCEPT_TYPES, 0));
  if (!request ||
      !WinHttpSendRequest(request.get(), WINHTTP_NO_ADDITIONAL_HEADERS, 0,
                          WINHTTP_NO_REQUEST_DATA, 0, 0, 0) ||
      !WinHttpReceiveResponse(request.get(), nullptr)) {
    return false;
  }
  DWORD status = 0;
  DWORD bytes = sizeof(status);
  if (!WinHttpQueryHeaders(
          request.get(), WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER,
          WINHTTP_HEADER_NAME_BY_INDEX, &status, &bytes,
          WINHTTP_NO_HEADER_INDEX) || status != 200) {
    return false;
  }
  std::string body;
  while (true) {
    DWORD available = 0;
    if (!WinHttpQueryDataAvailable(request.get(), &available)) return false;
    if (available == 0) break;
    if (body.size() + available > 64 * 1024) return false;
    const auto offset = body.size();
    body.resize(offset + available);
    DWORD read = 0;
    if (!WinHttpReadData(request.get(), body.data() + offset, available, &read) ||
        read == 0 || read > available) {
      return false;
    }
    body.resize(offset + read);
  }
  return std::all_of(
      required_markers.begin(), required_markers.end(),
      [&](std::string_view marker) { return body.find(marker) != std::string::npos; });
}

std::string timestamp_now() {
  SYSTEMTIME value{};
  GetSystemTime(&value);
  std::ostringstream output;
  output << std::setfill('0') << std::setw(4) << value.wYear << '-'
         << std::setw(2) << value.wMonth << '-' << std::setw(2) << value.wDay
         << 'T' << std::setw(2) << value.wHour << ':' << std::setw(2)
         << value.wMinute << ':' << std::setw(2) << value.wSecond << '.'
         << std::setw(3) << value.wMilliseconds << 'Z';
  return output.str();
}

template <typename Operation>
check_result run_check(std::string id, Operation operation) {
  const auto started = std::chrono::steady_clock::now();
  const bool passed = operation();
  const auto elapsed = std::chrono::duration_cast<std::chrono::milliseconds>(
      std::chrono::steady_clock::now() - started);
  return {std::move(id), passed,
          static_cast<unsigned long long>(std::max<std::int64_t>(0, elapsed.count()))};
}

void write_error(int code, std::string_view message) {
  std::cout << "{\"jsonrpc\":\"2.0\",\"id\":2,\"error\":{\"code\":"
            << code << ",\"message\":\"" << message << "\"}}\n"
            << std::flush;
}

void execute_health(const std::string& line) {
  const auto profile = extract_json_string(line, "profileId");
  const auto phase = extract_json_string(line, "phase");
  const auto expected = extract_json_string(line, "expectedCommitSha");
  if (line.find("\"name\":\"deployment.health.run\"") == std::string::npos ||
      line.find("\"schemaVersion\":1") == std::string::npos || !profile ||
      !phase || !expected || *profile != "ari-loopback-production-v1" ||
      (*phase != "pre-deploy" && *phase != "post-deploy") ||
      !hex_commit(*expected)) {
    write_error(-32602, "Invalid deployment health request");
    return;
  }

  const auto started_at = timestamp_now();
  std::vector<check_result> checks;
  checks.push_back(run_check("git-head-match", [&]() {
    const auto actual = git_head();
    return actual && *actual == *expected;
  }));
  checks.push_back(run_check("web-loopback-health", []() {
    return loopback_http_ok(
        3100, L"/api/health",
        {"\"status\":\"ok\"", "\"storage\":\"ready\""});
  }));
  checks.push_back(run_check("agent-host-loopback-health", []() {
    return loopback_http_ok(
        3210, L"/health",
        {"\"status\":\"ok\"", "\"protocolVersion\":9",
         "\"schemaVersion\":11"});
  }));
  const bool passed = std::all_of(checks.begin(), checks.end(),
                                  [](const check_result& check) {
                                    return check.passed;
                                  });
  const auto completed_at = timestamp_now();
  std::cout
      << "{\"jsonrpc\":\"2.0\",\"id\":2,\"result\":{\"content\":[{\"type\":\"text\",\"text\":\"deployment-health-result\"}],\"structuredContent\":{\"schemaVersion\":1,\"kind\":\"deployment-health-result\",\"profileId\":\""
      << *profile << "\",\"phase\":\"" << *phase
      << "\",\"commitSha\":\"" << *expected << "\",\"status\":\""
      << (passed ? "passed" : "failed") << "\",\"startedAt\":\""
      << started_at << "\",\"completedAt\":\"" << completed_at
      << "\",\"checks\":[";
  for (std::size_t index = 0; index < checks.size(); ++index) {
    if (index) std::cout << ',';
    const auto& check = checks[index];
    std::cout << "{\"id\":\"" << check.id << "\",\"status\":\""
              << (check.passed ? "passed" : "failed")
              << "\",\"durationMs\":" << check.duration_ms << '}';
  }
  std::cout << "]},\"isError\":false}}\n" << std::flush;
}

}  // namespace

int wmain() {
  if (_setmode(_fileno(stdin), _O_BINARY) == -1 ||
      _setmode(_fileno(stdout), _O_BINARY) == -1 ||
      _setmode(_fileno(stderr), _O_BINARY) == -1) {
    return 2;
  }
  std::string line;
  while (std::getline(std::cin, line)) {
    if (line.find("\"method\":\"initialize\"") != std::string::npos) {
      std::cout << "{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"protocolVersion\":\"2025-06-18\",\"capabilities\":{\"tools\":{}},\"serverInfo\":{\"name\":\"ari-deployment-health-runner\",\"version\":\"1.0.1\"}}}\n"
                << std::flush;
    } else if (line.find("\"method\":\"tools/call\"") != std::string::npos) {
      execute_health(line);
    }
  }
  return 0;
}
