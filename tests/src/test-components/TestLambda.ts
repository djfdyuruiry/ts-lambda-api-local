import * as path from "path"

import { AppConfig, ApiLambdaApp } from "ts-lambda-api"

// Lambda handler fixture used by the container acceptance tests
// (tests/src/ContainerAcceptanceTests.ts). It is mounted into the AWS Lambda
// runtime container via the project directory and invoked exactly like a
// real consumer's function would be.

let appConfig = new AppConfig()

appConfig.openApi.enabled = true

let app = new ApiLambdaApp(
    [ path.join(__dirname, "../test-controllers") ],
    appConfig
)

export const handler = app.createHandler()