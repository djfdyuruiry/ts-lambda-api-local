import * as fs from "fs"
import * as path from "path"
import * as temp from "temp"

import { sync as calculateFileMd5Sync } from "md5-file"
import { RestClient } from "typed-rest-client"
import { BasicCredentialHandler } from "typed-rest-client/Handlers"
import { HttpClient } from "typed-rest-client/HttpClient"
import { IHttpClientResponse } from "typed-rest-client/Interfaces";

import { ApiConsoleApp } from "../../dist/ts-lambda-api-local"

import { Message } from "./test-controllers/Message"
import { TestAuthFilter } from "./test-components/TestAuthFilter"
import { AppConfig } from "ts-lambda-api";

const BASE_URL = "http://localhost:8080"
const TEST_FILE_PATH = path.join(__dirname, "../test.pdf")
const TEST_FILE_SIZE = 19605
const TEST_FILE_MD5 = "bb0cf6ccd0fe8e18e0a14e8028709abe"

class ConsoleAcceptanceTests {
    private app: ApiConsoleApp
    public restClient: RestClient
    public httpClient: HttpClient
    public outputFile: temp.OpenFile

    public appArgs: string[]
    public appConfig: AppConfig

    public async setup() {
        this.restClient = new RestClient(
            "jest tests",
            BASE_URL,
            null,
            { allowRedirects: false }
        )
        this.httpClient = this.restClient.client

        this.appArgs = []

        this.outputFile = temp.openSync()

        await this.buildApp()
    }

    public async teardown() {
        await this.app.stopServer()
        fs.rmSync(this.outputFile.path)
    }

    public async buildApp(configBlock?: (app: ApiConsoleApp) => void) {
        if (this.app) {
            await this.app.stopServer()
        }

        this.app = new ApiConsoleApp(
            [ path.join(__dirname, "test-controllers") ],
            this.appConfig
        )

        if (configBlock) {
            configBlock(this.app)
        }

        // run the API directly in this process, the container backed
        // execution mode is covered by ContainerAcceptanceTests
        await this.app.runServer([ "--in-process", ...this.appArgs ])
    }
}

describe("ConsoleAcceptanceTests", () => {
    let test: ConsoleAcceptanceTests

    beforeEach(async () => {
        test = new ConsoleAcceptanceTests()

        await test.setup()
    })

    afterEach(async () => {
        await test.teardown()
    })

    it("when_valid_http_get_request_sent_then_app_returns_response_body_and_200_ok", async () => {
        let response = await test.restClient.get<Message>("/")

        expect(response.statusCode).toBe(200)
        expect(response.result.text).toBe("hello")
    })

    it("when_valid_http_post_json_request_sent_then_app_returns_response_body_and_201_created", async () => {
        let message: Message = { text: "hello there" }
        let response = await test.restClient.create<Message>("/echo", message)

        expect(response.statusCode).toBe(201)
        expect(response.result).toEqual(message)
    })

    it("when_valid_http_post_request_sent_then_app_returns_response_body_and_200_ok", async () => {
        let body = "I am the body of the POST request, so I am"
        let response = await test.httpClient.post(
            `${BASE_URL}/echo-body`,
            body
        )

        expect(response.message.statusCode).toEqual(200)
        expect(await response.readBody()).toEqual(body)
    })

    it("when_valid_http_get_request_sent_then_app_returns_binary_response_body_and_200_ok", async () => {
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
    })

    it("when_valid_http_get_request_with_query_param_sent_then_app_passes_param_to_endpoint", async () => {
        let response = await test.restClient.get<Message>("/query?message=hello from query")

        expect(response.statusCode).toBe(200)
        expect(response.result.text).toBe("hello from query")
    })

    it("when_app_has_basic_auth_configured_and_request_received_with_correct_credentials_then_app_returns_200_ok", async () => {
        await test.buildApp(app =>
            app.middlewareRegistry.addAuthFilter(new TestAuthFilter())
        )

        test.httpClient.handlers.push(
            new BasicCredentialHandler("user", "pass")
        )

        let response = await test.restClient.get<Message>("/")

        expect(response.statusCode).toBe(200)
    })

    it("when_app_has_basic_auth_configured_and_request_received_with_incorrect_credentials_then_app_returns_401_unauthorized", async () => {
        await test.buildApp(app =>
            app.middlewareRegistry.addAuthFilter(new TestAuthFilter())
        )

        test.httpClient.handlers.push(
            new BasicCredentialHandler("long", "walk")
        )

        await expect(async () => await test.restClient.get<Message>("/"))
            .rejects.toThrow("Failed request: (401)")
    })

    it("when_app_has_basic_auth_configured_and_request_received_without_credentials_then_app_returns_401_unauthorized", async () => {
        await test.buildApp(app =>
            app.middlewareRegistry.addAuthFilter(new TestAuthFilter())
        )

        await expect(async () => await test.restClient.get<Message>("/"))
            .rejects.toThrow("Failed request: (401)")
    })

    describe.each([
        ["--port"],
        ["-p"]
    ])("when_port_set_in_app_args_then_app_listens_on_given_port(%s)", (portFlag: string) => {
        it("app_listens_on_the_given_port", async () => {
            test.appArgs = [portFlag, "3669"]

            await test.buildApp()

            let response = await test.httpClient.get("http://localhost:3669/")

            expect(response.message.statusCode).toBe(200)
        })
    })

    it("when_openapi_is_enabled_then_app_serves_swagger_ui", async () => {
        test.appConfig = new AppConfig()
        test.appConfig.openApi.enabled = true

        await test.buildApp()

        let swaggerUrl = `${BASE_URL}/swagger/`

        let response = await test.httpClient.get(swaggerUrl)
        let responseBody = await response.readBody()

        expect(response.message.statusCode).toBe(200)
        expect(responseBody).toContain(`<div id="swagger-ui"></div>`)
    })

    describe.each([
        [true],
        [false]
    ])("when_log_timestamps_is_configured_then_app_builds_without_exception(%s)", (value: boolean) => {
        it("app_builds_without_exception", async () => {
            test.appConfig = new AppConfig()

            test.appConfig.serverLogger.logTimestamp = value

            await test.buildApp()
        })
    })

    describe.each([
        [null],
        [undefined]
    ])("when_server_logger_is_missing_then_app_builds_without_exception(%s)", (value: any) => {
        it("app_builds_without_exception", async () => {
            test.appConfig = new AppConfig()

            test.appConfig.serverLogger = value

            await test.buildApp()
        })
    })

    describe.each([
        [null],
        [undefined]
    ])("when_config_is_missing_then_app_builds_without_exception(%s)", (value: any) => {
        it("app_builds_without_exception", async () => {
            test.appConfig = value

            await test.buildApp()
        })
    })
})