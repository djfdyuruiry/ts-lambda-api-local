import * as path from "path"

import { AppConfig, LogLevel } from "ts-lambda-api"

import { ApiConsoleApp } from "../../../dist/ts-lambda-api-local"

let appConfig = new AppConfig()

appConfig.openApi.enabled = true
appConfig.serverLogger.level = LogLevel.trace

let app = new ApiConsoleApp(
    [ path.join(__dirname, "../test-controllers") ],
    appConfig
)

// Run against the official AWS Lambda runtime container using the test
// Lambda handler fixture. The handler path is resolved relative to the
// project directory (the current working directory), see the project
// README for all available options. Pass --in-process to run the API
// directly in this process instead.
app.runServer([
    "--handler", "tests/js/test-components/TestLambda.handler"
]).catch(ex => {
    console.error(ex)
    process.exit(1)
})