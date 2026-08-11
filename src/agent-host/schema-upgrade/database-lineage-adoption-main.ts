import { runDatabaseLineageAdoptionCli } from
  "./database-lineage-adoption-cli";

const result = runDatabaseLineageAdoptionCli(process.argv.slice(2));
process.stdout.write(result.stdout);
process.exitCode = result.exitCode;
