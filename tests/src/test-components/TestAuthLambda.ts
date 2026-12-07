import * as path from "path"

import { AppConfig, ApiLambdaApp } from "ts-lambda-api"

// Lambda handler fixture used by the container acceptance tests
// (tests/src/ContainerAcceptanceTests.ts), configured with basic auth.

import { TestAuthFilter } from "./TestAuthFilter"

let appConfig = new AppConfig()

appConfig.openApi.enabled = true

let app = new ApiLambdaApp(
    [ path.join(__dirname, "../test-controllers") ],
    appConfig
)

app.middlewareRegistry.addAuthFilter(new TestAuthFilter())

export const handler = app.createHandler()