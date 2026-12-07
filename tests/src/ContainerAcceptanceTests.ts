import * as fs from "fs"
import * as os from "os"
import * as path from "path"
import * as temp from "temp"

import { Expect, Setup, Teardown, Test, TestFixture, Timeout } from "alsatian"
import { sync as calculateFileMd5Sync } from "md5-file"
import { RestClient } from "typed-rest-client"
import { BasicCredentialHandler } from "typed-rest-client/Handlers"
import { HttpClient } from "typed-rest-client/HttpClient"
import { IHttpClientResponse } from "typed-rest-client/Interfaces";

import { AppConfig, LogFactory } from "ts-lambda-api";

import { ApiConsoleApp, LambdaRuntimeContainer } from "../../dist/ts-lambda-api-local"

import { Message } from "./test-controllers/Message"

// alsatian applies its default 500ms timeout to the test body only, which is
// too short for the tests in this fixture that start the AWS Lambda runtime
// container inside the body (container startup takes roughly a second, and
// the emulator readiness poll can take up to 30 seconds in the worst case),
// so every test here is given a generous timeout
const TEST_TIMEOUT_MS = 60000

/**
 * Acceptance tests which run the API inside the official AWS Lambda
 * runtime container, invoking the Lambda handler through the runtime
 * interface emulator. Docker must be available to run these tests.
 */
@TestFixture()
export class ContainerAcceptanceTests {
    private static readonly BASE_URL = "http://localhost:8080"
    private static readonly HANDLER = "tests/js/test-components/TestLambda.handler"
    private static readonly AUTH_HANDLER = "tests/js/test-components/TestAuthLambda.handler"
    private static readonly THROWING_HANDLER = "tests/js/test-components/ThrowingLambda.handler"
    private static readonly MISSING_IMAGE = "public.ecr.aws/lambda/nodejs:999999"
    private static readonly TEST_FILE_PATH = path.join(__dirname, "../test.pdf")
    private static readonly TEST_FILE_SIZE = 19605
    private static readonly TEST_FILE_MD5 = "bb0cf6ccd0fe8e18e0a14e8028709abe"
    private static readonly MISSING_HANDLER_ERROR =
        "The --handler argument is required when running against the AWS Lambda runtime container, " +
        "e.g. --handler dist/lambda.handler. " +
        "Use --in-process to run the API directly in this process instead."

    private app: ApiConsoleApp
    private startingApp?: Promise<void>
    private restClient: RestClient
    private httpClient: HttpClient
    private outputFile: temp.OpenFile

    @Setup
    public async setup() {
        this.restClient = new RestClient(
            "alsatian tests",
            ContainerAcceptanceTests.BASE_URL,
            null,
            { allowRedirects: false }
        )
        this.httpClient = this.restClient.client

        this.outputFile = temp.openSync()

        await this.buildApp()
    }

    @Teardown
    public async teardown() {
        await this.stopCurrentApp()

        fs.rmSync(this.outputFile.path)
    }

    @Timeout(TEST_TIMEOUT_MS)
    @Test()
    public async when_valid_http_get_request_sent_then_container_returns_response_body_and_200_ok() {
        let response = await this.restClient.get<Message>("/")

        Expect(response.statusCode).toBe(200)
        Expect(response.result.text).toBe("hello")
    }

    @Timeout(TEST_TIMEOUT_MS)
    @Test()
    public async when_valid_http_post_json_request_sent_then_container_returns_response_body_and_201_created() {
        let message: Message = { text: "hello there" }
        let response = await this.restClient.create<Message>("/echo", message)

        Expect(response.statusCode).toBe(201)
        Expect(response.result).toEqual(message)
    }

    @Timeout(TEST_TIMEOUT_MS)
    @Test()
    public async when_valid_http_post_request_sent_then_container_returns_response_body_and_200_ok() {
        let body = "I am the body of the POST request, so I am"
        let response = await this.httpClient.post(
            `${ContainerAcceptanceTests.BASE_URL}/echo-body`,
            body
        )

        Expect(response.message.statusCode).toEqual(200)
        Expect(await response.readBody()).toEqual(body)
    }

    @Timeout(TEST_TIMEOUT_MS)
    @Test()
    public async when_valid_http_post_binary_request_sent_then_container_returns_binary_response_body_and_200_ok() {
        let response: IHttpClientResponse
        let testFileStream = fs.createReadStream(ContainerAcceptanceTests.TEST_FILE_PATH)

        try {
            response = await this.httpClient.sendStream(
                "POST",
                `${ContainerAcceptanceTests.BASE_URL}/echo-binary-body`,
                testFileStream,
                {
                    "content-type": "application/pdf"
                }
            )
        } finally {
            testFileStream.close()
        }

        let outputStream = fs.createWriteStream(null, { fd: this.outputFile.fd })

        try {
            response.message.pipe(outputStream)
            await new Promise(r => response.message.on("end", r))
        } finally {
            outputStream.close()
        }

        Expect(response.message.statusCode).toEqual(200)

        Expect(
            fs.statSync(this.outputFile.path).size
        ).toBe(
            ContainerAcceptanceTests.TEST_FILE_SIZE
        )

        Expect(
            calculateFileMd5Sync(this.outputFile.path)
        ).toBe(
            ContainerAcceptanceTests.TEST_FILE_MD5
        )
    }

    @Timeout(TEST_TIMEOUT_MS)
    @Test()
    public async when_valid_http_get_request_with_query_param_sent_then_container_passes_param_to_endpoint() {
        let response = await this.restClient.get<Message>("/query?message=hello from query")

        Expect(response.statusCode).toBe(200)
        Expect(response.result.text).toBe("hello from query")
    }

    @Timeout(TEST_TIMEOUT_MS)
    @Test()
    public async when_openapi_is_enabled_then_container_serves_open_api_spec() {
        let response = await this.httpClient.get(`${ContainerAcceptanceTests.BASE_URL}/open-api.json`)
        let responseBody = await response.readBody()

        Expect(response.message.statusCode).toEqual(200)
        Expect(responseBody).toContain("paths")
    }

    @Timeout(TEST_TIMEOUT_MS)
    @Test()
    public async when_openapi_is_enabled_then_app_serves_swagger_ui() {
        let swaggerUrl = `${ContainerAcceptanceTests.BASE_URL}/swagger/`

        let response = await this.httpClient.get(swaggerUrl)
        let responseBody = await response.readBody()

        Expect(response.message.statusCode).toEqual(200)
        Expect(responseBody).toContain(`<div id="swagger-ui"></div>`)
    }

    @Timeout(TEST_TIMEOUT_MS)
    @Test()
    public async when_port_set_in_app_args_then_app_listens_on_given_port() {
        await this.buildApp(ContainerAcceptanceTests.HANDLER, [ "--port", "3669" ])

        let response = await this.httpClient.get("http://localhost:3669/")

        Expect(response.message.statusCode).toBe(200)
    }

    @Timeout(TEST_TIMEOUT_MS)
    @Test()
    public async when_handler_has_basic_auth_configured_and_request_received_with_correct_credentials_then_app_returns_200_ok() {
        await this.buildApp(ContainerAcceptanceTests.AUTH_HANDLER)

        this.httpClient.handlers.push(
            new BasicCredentialHandler("user", "pass")
        )

        let response = await this.restClient.get<Message>("/")

        Expect(response.statusCode).toBe(200)
    }

    @Timeout(TEST_TIMEOUT_MS)
    @Test()
    public async when_handler_has_basic_auth_configured_and_request_received_with_incorrect_credentials_then_app_returns_401_unauthorized() {
        await this.buildApp(ContainerAcceptanceTests.AUTH_HANDLER)

        this.httpClient.handlers.push(
            new BasicCredentialHandler("long", "walk")
        )

        await Expect(async () => await this.restClient.get<Message>("/"))
            .toThrowErrorAsync(Error, "Failed request: (401)")
    }

    @Timeout(TEST_TIMEOUT_MS)
    @Test()
    public async when_handler_argument_missing_then_app_fails_to_start() {
        let app = await this.createAppWithoutStarting()

        await Expect(async () => await app.runServer([]))
            .toThrowErrorAsync(Error, ContainerAcceptanceTests.MISSING_HANDLER_ERROR)
    }

    @Timeout(TEST_TIMEOUT_MS)
    @Test()
    public async when_invalid_node_version_then_app_fails_to_start() {
        let app = await this.createAppWithoutStarting()

        await Expect(async () => await app.runServer([
            "--handler", ContainerAcceptanceTests.HANDLER,
            "--node-version", "not-a-version"
        ]))
            .toThrowErrorAsync(Error, "Invalid --node-version 'not-a-version' - expected a Node.js major version number, e.g. 26")
    }

    @Timeout(TEST_TIMEOUT_MS)
    @Test()
    public async when_handler_module_missing_then_app_fails_to_start() {
        let app = await this.createAppWithoutStarting()

        await Expect(async () => await app.runServer([
            "--handler", "tests/js/test-components/DoesNotExist.handler"
        ]))
            .toThrowErrorAsync(
                Error,
                `Handler module not found: ${path.join(process.cwd(), "tests/js/test-components/DoesNotExist.js")}` +
                " - check the --handler argument and make sure the project is built"
            )
    }

    @Timeout(TEST_TIMEOUT_MS)
    @Test()
    public async when_project_dir_missing_then_app_fails_to_start() {
        let app = await this.createAppWithoutStarting()
        let missingDir = path.join(os.tmpdir(), `ts-lambda-api-local-missing-project-dir-${process.pid}`)

        await Expect(async () => await app.runServer([
            "--handler", ContainerAcceptanceTests.HANDLER,
            "--project-dir", missingDir
        ]))
            .toThrowErrorAsync(Error, `Project directory does not exist: ${missingDir}`)
    }

    @Timeout(TEST_TIMEOUT_MS)
    @Test()
    public async when_image_cannot_be_pulled_then_app_fails_to_start() {
        let app = await this.createAppWithoutStarting()

        await Expect(async () => await app.runServer([
            "--handler", ContainerAcceptanceTests.HANDLER,
            "--image", ContainerAcceptanceTests.MISSING_IMAGE
        ]))
            .toThrowErrorAsync(
                Error,
                `Failed to pull image ${ContainerAcceptanceTests.MISSING_IMAGE} - ` +
                "check the Node.js version is a supported AWS Lambda runtime (e.g. 18, 20, 22, 24, 26)"
            )
    }

    @Timeout(TEST_TIMEOUT_MS)
    @Test()
    public async when_handler_throws_then_app_returns_500_with_error_details() {
        await this.buildApp(ContainerAcceptanceTests.THROWING_HANDLER)

        let response = await this.httpClient.get(`${ContainerAcceptanceTests.BASE_URL}/`)
        let responseBody = await response.readBody()

        Expect(response.message.statusCode).toEqual(500)
        Expect(responseBody).toContain("Lambda invocation failed")
    }

    @Timeout(TEST_TIMEOUT_MS)
    @Test()
    public async when_container_stopped_synchronously_then_handler_no_longer_invokable() {
        let logger = new LogFactory(new AppConfig()).getLogger(ContainerAcceptanceTests)

        let container = new LambdaRuntimeContainer(logger, {
            image: "public.ecr.aws/lambda/nodejs:26",
            handler: ContainerAcceptanceTests.HANDLER,
            projectDir: process.cwd()
        })

        await container.start()

        let invocation = await container.invoke({ httpMethod: "GET", path: "/" })

        Expect(invocation.httpStatusCode).toBe(200)
        Expect(invocation.body).toContain("hello")

        container.stopSync()

        await Expect(async () => await container.invoke({ httpMethod: "GET", path: "/" }))
            .toThrowErrorAsync(Error, "fetch failed")
    }

    @Timeout(TEST_TIMEOUT_MS)
    @Test()
    public async when_container_not_started_then_stop_sync_is_a_no_op_and_invoke_fails() {
        let logger = new LogFactory(new AppConfig()).getLogger(ContainerAcceptanceTests)

        let container = new LambdaRuntimeContainer(logger, {
            image: "public.ecr.aws/lambda/nodejs:26",
            handler: ContainerAcceptanceTests.HANDLER,
            projectDir: process.cwd()
        })

        // stopping a container that was never started must be a safe no-op
        container.stopSync()

        await Expect(async () => await container.invoke({ httpMethod: "GET", path: "/" }))
            .toThrowErrorAsync(Error, "Lambda runtime container has not been started")
    }

    @Timeout(TEST_TIMEOUT_MS)
    @Test()
    public async when_handler_is_not_in_valid_format_then_app_fails_to_start() {
        let app = await this.createAppWithoutStarting()

        await Expect(async () => await app.runServer([
            "--handler", "invalid-handler-without-a-function"
        ]))
            .toThrowErrorAsync(
                Error,
                "Invalid handler 'invalid-handler-without-a-function' - expected format <module path>.<function name>, e.g. dist/lambda.handler"
            )
    }

    @Timeout(TEST_TIMEOUT_MS)
    @Test()
    public async when_dependencies_are_not_installed_then_app_fails_to_start() {
        let app = await this.createAppWithoutStarting()
        let projectDir = fs.mkdtempSync(path.join(os.tmpdir(), "ts-lambda-api-local-deps-"))

        try {
            fs.writeFileSync(path.join(projectDir, "package.json"), "{}")

            await Expect(async () => await app.runServer([
                "--handler", ContainerAcceptanceTests.HANDLER,
                "--project-dir", projectDir
            ]))
                .toThrowErrorAsync(Error, `Dependencies are not installed in ${projectDir} - run npm install first`)
        } finally {
            fs.rmSync(projectDir, { recursive: true, force: true })
        }
    }

    private async buildApp(handler: string = ContainerAcceptanceTests.HANDLER, appArgs: string[] = []) {
        await this.stopCurrentApp()

        let app = this.createUnstartedApp()
        this.app = app
        this.startingApp = app.runServer([
            "--handler", handler,
            ...appArgs
        ])

        try {
            await this.startingApp
        } catch (ex) {
            // runServer cleans up after itself when startup fails, there is
            // no app left to stop
            this.app = undefined

            throw ex
        } finally {
            this.startingApp = undefined
        }
    }

    private async createAppWithoutStarting() {
        await this.stopCurrentApp()

        // deliberately not assigned to this.app, the server is never
        // started so there is nothing to clean up in teardown
        return this.createUnstartedApp()
    }

    private createUnstartedApp() {
        let appConfig = new AppConfig()
        appConfig.openApi.enabled = true

        return new ApiConsoleApp(
            [ path.join(__dirname, "test-controllers") ],
            appConfig
        )
    }

    private async stopCurrentApp() {
        if (!this.app) {
            return
        }

        let app = this.app
        let starting = this.startingApp

        this.app = undefined
        this.startingApp = undefined

        // if a previous test timed out while the app was still starting,
        // wait for the in-flight startup to settle before stopping it, so
        // the container is not orphaned and later tests start clean
        if (starting) {
            let failed = false

            await starting.catch(() => {
                failed = true
            })

            if (failed) {
                // startup failed and runServer already cleaned up after
                // itself, there is nothing left to stop
                return
            }
        }

        await app.stopServer()
    }
}