import { runHostDatabaseV10UpgradeCli } from
  "./host-database-v10-upgrade-cli";

void runHostDatabaseV10UpgradeCli(process.argv.slice(2)).then((result) => {
  process.stdout.write(result.stdout);
  process.exitCode = result.exitCode;
});
