import * as fs from "fs"
import * as os from "os"
import * as path from "path"
import * as temp from "temp"

import { sync as calculateFileMd5Sync } from "md5-file"
import { RestClient } from "typed-rest-client"
import { BasicCredentialHandler } from "typed-rest-client/Handlers"
import { HttpClient } from "typed-rest-client/HttpClient"
import { IHttpClientResponse } from "typed-rest-client/Interfaces";

import { AppConfig, LogFactory } from "ts-lambda-api";

import { ApiConsoleApp, LambdaRuntimeContainer } from "../../dist/ts-lambda-api-local"

import { Message } from "./test-controllers/Message"

// starting the AWS Lambda runtime container and waiting for the emulator to
// become ready can take well over jest's default 5000 ms timeout (the
// readiness poll can take up to 30 seconds in the worst case, and on CI the
// first test also pulls the runtime image), so every test here is given a
// generous timeout. jest does NOT apply the per-test timeout passed to it() to
// the beforeEach/afterEach hooks - they fall back to the default timeout - so
// the hooks below are given the same timeout explicitly.
const TEST_TIMEOUT_MS = 60000

const BASE_URL = "http://localhost:8080"
const HANDLER = "tests/js/test-components/TestLambda.handler"
const AUTH_HANDLER = "tests/js/test-components/TestAuthLambda.handler"
const THROWING_HANDLER = "tests/js/test-components/ThrowingLambda.handler"
const MISSING_IMAGE = "public.ecr.aws/lambda/nodejs:999999"
const TEST_FILE_PATH = path.join(__dirname, "../test.pdf")
const TEST_FILE_SIZE = 19605
const TEST_FILE_MD5 = "bb0cf6ccd0fe8e18e0a14e8028709abe"
const MISSING_HANDLER_ERROR =
    "The --handler argument is required when running against the AWS Lambda runtime container, " +
    "e.g. --handler dist/lambda.handler. " +
    "Use --in-process to run the API directly in this process instead."

/**
 * Acceptance tests which run the API inside the official AWS Lambda
 * runtime container, invoking the Lambda handler through the runtime
 * interface emulator. Docker must be available to run these tests.
 */
class ContainerAcceptanceTests {
    private app: ApiConsoleApp
    private startingApp?: Promise<void>
    public restClient: RestClient
    public httpClient: HttpClient
    public outputFile: temp.OpenFile

    public async setup() {
        this.restClient = new RestClient(
            "jest tests",
            BASE_URL,
            null,
            { allowRedirects: false }
        )
        this.httpClient = this.restClient.client

        this.outputFile = temp.openSync()

        await this.buildApp()
    }

    public async teardown() {
        await this.stopCurrentApp()

        fs.rmSync(this.outputFile.path)
    }

    public async buildApp(handler: string = HANDLER, appArgs: string[] = []) {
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

    public async createAppWithoutStarting() {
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

describe("ContainerAcceptanceTests", () => {
    let test: ContainerAcceptanceTests

    beforeEach(async () => {
        test = new ContainerAcceptanceTests()

        await test.setup()
    }, TEST_TIMEOUT_MS)

    afterEach(async () => {
        await test.teardown()
    }, TEST_TIMEOUT_MS)

    it("when_valid_http_get_request_sent_then_container_returns_response_body_and_200_ok", async () => {
        let response = await test.restClient.get<Message>("/")

        expect(response.statusCode).toBe(200)
        expect(response.result.text).toBe("hello")
    }, TEST_TIMEOUT_MS)

    it("when_valid_http_post_json_request_sent_then_container_returns_response_body_and_201_created", async () => {
        let message: Message = { text: "hello there" }
        let response = await test.restClient.create<Message>("/echo", message)

        expect(response.statusCode).toBe(201)
        expect(response.result).toEqual(message)
    }, TEST_TIMEOUT_MS)

    it("when_valid_http_post_request_sent_then_container_returns_response_body_and_200_ok", async () => {
        let body = "I am the body of the POST request, so I am"
        let response = await test.httpClient.post(
            `${BASE_URL}/echo-body`,
            body
        )

        expect(response.message.statusCode).toEqual(200)
        expect(await response.readBody()).toEqual(body)
    }, TEST_TIMEOUT_MS)

    it("when_valid_http_post_binary_request_sent_then_container_returns_binary_response_body_and_200_ok", async () => {
        let response: IHttpClientResponse
        let testFileStream = fs.createReadStream(TEST_FILE_PATH)

        try {
            response = await test.httpClient.sendStream(
                "POST",
                `${BASE_URL}/echo-binary-body`,
                testFileStream,
                {
                    "content-type": "application/pdf"
                }
            )
        } finally {
            testFileStream.close()
        }

        let outputStream = fs.createWriteStream(null, { fd: test.outputFile.fd })

        try {
            response.message.pipe(outputStream)
            await new Promise(r => response.message.on("end", r))
        } finally {
            outputStream.close()
        }

        expect(response.message.statusCode).toEqual(200)

        expect(
            fs.statSync(test.outputFile.path).size
        ).toBe(
            TEST_FILE_SIZE
        )

        expect(
            calculateFileMd5Sync(test.outputFile.path)
        ).toBe(
            TEST_FILE_MD5
        )
    }, TEST_TIMEOUT_MS)

    it("when_valid_http_get_request_with_query_param_sent_then_container_passes_param_to_endpoint", async () => {
        let response = await test.restClient.get<Message>("/query?message=hello from query")

        expect(response.statusCode).toBe(200)
        expect(response.result.text).toBe("hello from query")
    }, TEST_TIMEOUT_MS)

    it("when_openapi_is_enabled_then_container_serves_open_api_spec", async () => {
        let response = await test.httpClient.get(`${BASE_URL}/open-api.json`)
        let responseBody = await response.readBody()

        expect(response.message.statusCode).toEqual(200)
        expect(responseBody).toContain("paths")
    }, TEST_TIMEOUT_MS)

    it("when_openapi_is_enabled_then_app_serves_swagger_ui", async () => {
        let swaggerUrl = `${BASE_URL}/swagger/`

        let response = await test.httpClient.get(swaggerUrl)
        let responseBody = await response.readBody()

        expect(response.message.statusCode).toEqual(200)
        expect(responseBody).toContain(`<div id="swagger-ui"></div>`)
    }, TEST_TIMEOUT_MS)

    it("when_port_set_in_app_args_then_app_listens_on_given_port", async () => {
        await test.buildApp(HANDLER, [ "--port", "3669" ])

        let response = await test.httpClient.get("http://localhost:3669/")

        expect(response.message.statusCode).toBe(200)
    }, TEST_TIMEOUT_MS)

    it("when_handler_has_basic_auth_configured_and_request_received_with_correct_credentials_then_app_returns_200_ok", async () => {
        await test.buildApp(AUTH_HANDLER)

        test.httpClient.handlers.push(
            new BasicCredentialHandler("user", "pass")
        )

        let response = await test.restClient.get<Message>("/")

        expect(response.statusCode).toBe(200)
    }, TEST_TIMEOUT_MS)

    it("when_handler_has_basic_auth_configured_and_request_received_with_incorrect_credentials_then_app_returns_401_unauthorized", async () => {
        await test.buildApp(AUTH_HANDLER)

        test.httpClient.handlers.push(
            new BasicCredentialHandler("long", "walk")
        )

        await expect(async () => await test.restClient.get<Message>("/"))
            .rejects.toThrow("Failed request: (401)")
    }, TEST_TIMEOUT_MS)

    it("when_handler_argument_missing_then_app_fails_to_start", async () => {
        let app = await test.createAppWithoutStarting()

        await expect(async () => await app.runServer([]))
            .rejects.toThrow(MISSING_HANDLER_ERROR)
    }, TEST_TIMEOUT_MS)

    it("when_invalid_node_version_then_app_fails_to_start", async () => {
        let app = await test.createAppWithoutStarting()

        await expect(async () => await app.runServer([
            "--handler", HANDLER,
            "--node-version", "not-a-version"
        ]))
            .rejects.toThrow("Invalid --node-version 'not-a-version' - expected a Node.js major version number, e.g. 26")
    }, TEST_TIMEOUT_MS)

    it("when_handler_module_missing_then_app_fails_to_start", async () => {
        let app = await test.createAppWithoutStarting()

        await expect(async () => await app.runServer([
            "--handler", "tests/js/test-components/DoesNotExist.handler"
        ]))
            .rejects.toThrow(
                `Handler module not found: ${path.join(process.cwd(), "tests/js/test-components/DoesNotExist.js")}` +
                " - check the --handler argument and make sure the project is built"
            )
    }, TEST_TIMEOUT_MS)

    it("when_project_dir_missing_then_app_fails_to_start", async () => {
        let app = await test.createAppWithoutStarting()
        let missingDir = path.join(os.tmpdir(), `ts-lambda-api-local-missing-project-dir-${process.pid}`)

        await expect(async () => await app.runServer([
            "--handler", HANDLER,
            "--project-dir", missingDir
        ]))
            .rejects.toThrow(`Project directory does not exist: ${missingDir}`)
    }, TEST_TIMEOUT_MS)

    it("when_image_cannot_be_pulled_then_app_fails_to_start", async () => {
        let app = await test.createAppWithoutStarting()

        await expect(async () => await app.runServer([
            "--handler", HANDLER,
            "--image", MISSING_IMAGE
        ]))
            .rejects.toThrow(
                `Failed to pull image ${MISSING_IMAGE} - ` +
                "check the Node.js version is a supported AWS Lambda runtime (e.g. 18, 20, 22, 24, 26)"
            )
    }, TEST_TIMEOUT_MS)

    it("when_handler_throws_then_app_returns_500_with_error_details", async () => {
        await test.buildApp(THROWING_HANDLER)

        let response = await test.httpClient.get(`${BASE_URL}/`)
        let responseBody = await response.readBody()

        expect(response.message.statusCode).toEqual(500)
        expect(responseBody).toContain("Lambda invocation failed")
    }, TEST_TIMEOUT_MS)

    it("when_container_stopped_synchronously_then_handler_no_longer_invokable", async () => {
        let logger = new LogFactory(new AppConfig()).getLogger(ContainerAcceptanceTests)

        let container = new LambdaRuntimeContainer(logger, {
            image: "public.ecr.aws/lambda/nodejs:26",
            handler: HANDLER,
            projectDir: process.cwd()
        })

        await container.start()

        let invocation = await container.invoke({ httpMethod: "GET", path: "/" })

        expect(invocation.httpStatusCode).toBe(200)
        expect(invocation.body).toContain("hello")

        container.stopSync()

        await expect(async () => await container.invoke({ httpMethod: "GET", path: "/" }))
            .rejects.toThrow("fetch failed")
    }, TEST_TIMEOUT_MS)

    it("when_container_not_started_then_stop_sync_is_a_no_op_and_invoke_fails", async () => {
        let logger = new LogFactory(new AppConfig()).getLogger(ContainerAcceptanceTests)

        let container = new LambdaRuntimeContainer(logger, {
            image: "public.ecr.aws/lambda/nodejs:26",
            handler: HANDLER,
            projectDir: process.cwd()
        })

        // stopping a container that was never started must be a safe no-op
        container.stopSync()

        await expect(async () => await container.invoke({ httpMethod: "GET", path: "/" }))
            .rejects.toThrow("Lambda runtime container has not been started")
    }, TEST_TIMEOUT_MS)

    it("when_handler_is_not_in_valid_format_then_app_fails_to_start", async () => {
        let app = await test.createAppWithoutStarting()

        await expect(async () => await app.runServer([
            "--handler", "invalid-handler-without-a-function"
        ]))
            .rejects.toThrow(
                "Invalid handler 'invalid-handler-without-a-function' - expected format <module path>.<function name>, e.g. dist/lambda.handler"
            )
    }, TEST_TIMEOUT_MS)

    it("when_dependencies_are_not_installed_then_app_fails_to_start", async () => {
        let app = await test.createAppWithoutStarting()
        let projectDir = fs.mkdtempSync(path.join(os.tmpdir(), "ts-lambda-api-local-deps-"))

        try {
            fs.writeFileSync(path.join(projectDir, "package.json"), "{}")

            await expect(async () => await app.runServer([
                "--handler", HANDLER,
                "--project-dir", projectDir
            ]))
                .rejects.toThrow(`Dependencies are not installed in ${projectDir} - run npm install first`)
        } finally {
            fs.rmSync(projectDir, { recursive: true, force: true })
        }
    }, TEST_TIMEOUT_MS)
})