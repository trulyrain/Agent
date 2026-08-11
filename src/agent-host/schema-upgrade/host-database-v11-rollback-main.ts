import { runHostDatabaseV11RollbackCli } from
  "./host-database-v11-upgrade-cli";

void runHostDatabaseV11RollbackCli(process.argv.slice(2)).then((result) => {
  process.stdout.write(result.stdout);
  process.exitCode = result.exitCode;
});
