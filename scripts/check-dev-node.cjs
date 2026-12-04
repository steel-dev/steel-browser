const requiredNode = require("../package.json").engines.node;
const versionMessage = `Steel Browser development requires Node.js ${requiredNode} (found ${process.version}).`;

try {
  const { satisfies } = require("semver");

  if (!satisfies(process.version, requiredNode)) {
    console.error(`${versionMessage} Switch Node.js versions and rerun the command.`);
    process.exitCode = 1;
  }
} catch (error) {
  if (error.code !== "MODULE_NOT_FOUND") {
    throw error;
  }

  console.error(
    `${versionMessage} Run npm ci on a supported Node.js version to install the development dependencies.`,
  );
  process.exitCode = 1;
}
