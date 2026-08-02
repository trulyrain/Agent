#define WIN32_LEAN_AND_MEAN
#include <windows.h>

#include <fcntl.h>
#include <io.h>

#include <iostream>
#include <string>

int wmain(int argc, wchar_t** argv) {
  if (argc == 2 && std::wstring(argv[1]) == L"--child") {
    Sleep(10 * 60 * 1000);
    return 0;
  }
  if (_setmode(_fileno(stdin), _O_BINARY) == -1 ||
      _setmode(_fileno(stdout), _O_BINARY) == -1 ||
      _setmode(_fileno(stderr), _O_BINARY) == -1) {
    return 2;
  }
  std::string line;
  while (std::getline(std::cin, line)) {
    if (line.find("\"method\":\"initialize\"") != std::string::npos) {
      std::cout << "{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"protocolVersion\":\"2025-06-18\",\"capabilities\":{},\"serverInfo\":{\"name\":\"ari-canary\",\"version\":\"1.0.0\"}}}\n" << std::flush;
      continue;
    }
    if (line.find("\"method\":\"tools/call\"") != std::string::npos) {
      if (line.find("canary.block") != std::string::npos) {
        wchar_t executable[MAX_PATH]{};
        if (GetModuleFileNameW(nullptr, executable, MAX_PATH) == 0) return 3;
        std::wstring command = L"\"" + std::wstring(executable) + L"\" --child";
        STARTUPINFOW startup{};
        startup.cb = sizeof(startup);
        PROCESS_INFORMATION child{};
        if (!CreateProcessW(executable, command.data(), nullptr, nullptr, FALSE,
                            CREATE_NO_WINDOW, nullptr, nullptr, &startup,
                            &child)) {
          return 4;
        }
        FILETIME created{}, exited{}, kernel{}, user{};
        if (!GetProcessTimes(child.hProcess, &created, &exited, &kernel, &user)) {
          TerminateProcess(child.hProcess, 5);
          CloseHandle(child.hThread);
          CloseHandle(child.hProcess);
          return 5;
        }
        const unsigned long long creation_time =
            (static_cast<unsigned long long>(created.dwHighDateTime) << 32) |
            created.dwLowDateTime;
        std::cout << "{\"jsonrpc\":\"2.0\",\"method\":\"notifications/canary-child\",\"params\":{\"processId\":"
                  << child.dwProcessId << ",\"processCreationFileTime\":\""
                  << creation_time << "\"}}\n" << std::flush;
        CloseHandle(child.hThread);
        CloseHandle(child.hProcess);
        Sleep(10 * 60 * 1000);
        return 0;
      }
      std::cout << "{\"jsonrpc\":\"2.0\",\"id\":2,\"result\":{\"content\":[{\"type\":\"text\",\"text\":\"ari-mcp-canary-safe\"}]}}\n" << std::flush;
    }
  }
  return 0;
}
