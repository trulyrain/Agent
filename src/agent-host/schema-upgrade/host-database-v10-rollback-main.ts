import { runHostDatabaseV10RollbackCli } from
  "./host-database-v10-upgrade-cli";

void runHostDatabaseV10RollbackCli(process.argv.slice(2)).then((result) => {
  process.stdout.write(result.stdout);
  process.exitCode = result.exitCode;
});
