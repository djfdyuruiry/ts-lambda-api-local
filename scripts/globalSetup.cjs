const path = require("path")
const { execSync } = require("child_process")

module.exports = function() {
    // Compile the test controllers and Lambda handler fixtures so the runtime
    // ControllerLoader and the container acceptance tests (which mount
    // tests/js into the runtime container) can find them on disk.
    execSync("npx tsc -p ./tests --outDir tests/js", { stdio: "inherit", cwd: path.resolve(__dirname, "..") })
}