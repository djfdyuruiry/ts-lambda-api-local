import { raw as rawBodyParser } from "body-parser"
import commandLineArgs, { OptionDefinition } from "command-line-args"
import { NextFunction } from "connect"
import cors from "cors"
import express, { Request, Response, Application } from "express"
import { Server } from "http"
import { Container } from "inversify"
import * as path from "path"
import { serve as serveSwaggerUi, setup as setupSwaggerUi } from "swagger-ui-express"

import { ApiApp, ApiRequest, ApiResponse, timed, AppConfig, LogLevel  } from "ts-lambda-api"

import { LambdaInvocationResponse, LambdaRuntimeContainer } from "./LambdaRuntimeContainer"

/**
 * Console application which hosts a ts-lambda-api REST API for local testing.
 *
 * By default, the API runs inside the official AWS Lambda Node.js runtime
 * container, and the container's handler is invoked with the request event
 * through the runtime interface emulator (RIE) bundled with the image. This
 * is a good representation of the API as it will run on AWS Lambda.
 *
 * Passing `--in-process` instead runs the API directly in this process using
 * Express, which is faster to start but does not exercise the Lambda handler.
 *
 * In both modes, a request is mapped from the HTTP request to the Lambda
 * event format, processed, and the response is mapped to a standard HTTP
 * response and returned to the client.
 */
export class ApiConsoleApp extends ApiApp {
    private static readonly MAX_REQUEST_BODY_SIZE = "10000kb"
    private static readonly HTTP_METHODS_WITH_ENTITY = ["POST", "PUT", "PATCH"]
    private static readonly DEFAULT_NODE_VERSION = "26"
    private static readonly APP_OPTIONS: OptionDefinition[] = [
        { name: "port", alias: "p", type: Number, defaultValue: 8080 },
        { name: "host", alias: "h", type: String, defaultValue: "*" },
        { name: "cors-origin", alias: "c", type: String, defaultValue: "*" },
        { name: "handler", alias: "H", type: String },
        { name: "node-version", alias: "n", type: String, defaultValue: ApiConsoleApp.DEFAULT_NODE_VERSION },
        { name: "project-dir", alias: "d", type: String, defaultValue: process.cwd() },
        { name: "image", alias: "i", type: String },
        { name: "in-process", type: Boolean, defaultValue: false }
    ]

    protected readonly expressApp: Application

    private server?: Server
    private lambdaContainer?: LambdaRuntimeContainer

    private shutdownHandlers: Array<{ signal: string, handler: (signal: NodeJS.Signals) => void }> = []

    /**
     * Builds an new console app.
     *
     * If `appConfig` is not passed or the `serverLogger` property is missing, timestamps will be enabled for logger output.
     *
     * When running against the Lambda runtime container (the default), all API
     * configuration must live in the Lambda handler passed with `--handler`,
     * exactly as it is configured for deployment. The `appConfig` passed here
     * is only used for host-side concerns such as the Swagger UI and logging.
     *
     * @param controllersPath - The path to the directory containing the API controllers.
     * @param appConfig - Optional configuration for the application. If not provided, default values will be used.
     * @param autoInjectionEnabled - Whether automatic dependency injection is enabled. Defaults to `true` if not provided.
     * @param appContainer - An optional container for managing dependencies. If not provided, a new one will be created.
     *                       You must ensure `autoInjectionEnabled` reflects your IOC config if you provide an instance here.
     */
    public constructor(controllersPath: string[], appConfig?: AppConfig, autoInjectionEnabled?: boolean, appContainer?: Container) {
        if (!appConfig) {
            appConfig = new AppConfig()
        }

        if (!appConfig.serverLogger) {
            appConfig.serverLogger = {
                format: "string",
                level: LogLevel.info,
                logTimestamp: true
            }
        }

        if (appConfig.serverLogger.logTimestamp === null ||
            appConfig.serverLogger.logTimestamp === undefined) {
            appConfig.serverLogger.logTimestamp = true
        }

        super(controllersPath, appConfig, autoInjectionEnabled, appContainer)

        this.logger = this.logFactory.getLogger(ApiConsoleApp)
        this.expressApp = express()
    }

    @timed
    public async run(request: ApiRequest, context: any) {
        if (this.lambdaContainer) {
            return await this.runInContainer(request)
        }

        return await this.apiServer.processEvent(request, context)
    }

    /**
     * Starts the console app server.
     *
     * By default this starts the API inside the official AWS Lambda runtime
     * container, see the project README for all options.
     *
     * @param args Command line arguments for this server, see --help for more info.
     */
    public async runServer(args: string[]) {
        // eslint-disable-next-line @typescript-eslint/no-this-alias
        let self = this
        let options = this.parseArguments(args)
        let listenOnAllHosts = options.host === "*"
        let baseUrl = `http://${options.host as string}:${options.port as number}`

        this.logger.debug("Server base URL: %s", baseUrl)

        try {
            if (options["in-process"]) {
                await super.initialiseControllers()
            } else {
                await this.startLambdaRuntime(options)
            }

            this.configureServer(baseUrl, options)

            this.expressApp.all(
                "{*path}",
                (req, res, next) => self.handleHttpRequest(self, req, res, next)
            )

            this.server = await new Promise<Server> ((resolve, reject) => {
                try {
                    let server: Server

                    if (listenOnAllHosts) {
                        this.logger.debug("Listening on all hosts")

                        server = this.expressApp.listen(options.port)
                    } else {
                        this.logger.debug("Listening on host: %s", options.host)

                        server = this.expressApp.listen(
                            options.port,
                            options.host
                        )
                    }

                    // note: the express `listen` callback is invoked on bind
                    // errors too, so listen for the events directly instead
                    server.once("listening", () => resolve(server))
                    server.once("error", (ex: Error) => reject(ex))
                } catch (ex) {
                    reject(ex as Error)
                }
            })
        } catch (ex) {
            // startup failed after the Lambda runtime container may have been
            // started, clean it up before rethrowing
            await this.abortStartup()

            throw ex
        }

        this.logger.info(`Listening for HTTP requests on ${baseUrl} ...`)
    }

    private async abortStartup() {
        this.removeShutdownHandlers()

        if (this.lambdaContainer) {
            await this.lambdaContainer.stop()
            this.lambdaContainer = undefined
        }
    }

    private configureServer(baseUrl: string, options: any) {
        // setup CORS
        this.expressApp.use(cors({
            origin: options["cors-origin"]
        }))

        this.logger.debug("CORS origin set to: %s", options["cors-origin"])

        // setup body parser to Base64 encode request's
        this.expressApp.use(rawBodyParser({
            limit: ApiConsoleApp.MAX_REQUEST_BODY_SIZE,
            type: () => true
        }))

        this.logger.warn(
            "To simulate an AWS ALB or Application Gateway the max size for requests is limited to %s",
            ApiConsoleApp.MAX_REQUEST_BODY_SIZE
        )

        // setup SwaggerUI
        if (this.appConfig.openApi.enabled) {
            this.configureSwaggerUi(baseUrl)
        }
    }

    private configureSwaggerUi(baseUrl: string) {
        let basePath = this.appConfig.base || ""
        let specUrl = `${basePath}/open-api.json`
        let swaggerUiUrl = `${basePath}/swagger`

        this.logger.info("OpenAPI enabled, configuring SwaggerUI to be available @ %s%s",
            baseUrl, swaggerUiUrl)

        this.expressApp.use(
            swaggerUiUrl,
            serveSwaggerUi,
            setupSwaggerUi(null, {
                explorer : true,
                swaggerUrl: specUrl
            })
        )
    }

    public async stopServer() {
        if (!this.server) {
            throw new Error("stopServer can only be called after runServer has been called and has completed")
        }

        this.logger.info("Server shutting down")

        await new Promise<void>((resolve, reject) => {
            try {
                this.server.close(() => resolve())
            } catch (ex) {
                reject(ex as Error)
            }
        })

        this.removeShutdownHandlers()

        if (this.lambdaContainer) {
            await this.lambdaContainer.stop()
            this.lambdaContainer = undefined
        }
    }

    private parseArguments(args: string[]) {
        this.logger.trace("Command line arguments: %s", args)

        return commandLineArgs(ApiConsoleApp.APP_OPTIONS, {
            argv: args
        })
    }

    private async startLambdaRuntime(options: any) {
        let handler = options.handler as string

        if (!handler) {
            throw new Error(
                "The --handler argument is required when running against the AWS Lambda runtime container, " +
                "e.g. --handler dist/lambda.handler. " +
                "Use --in-process to run the API directly in this process instead."
            )
        }

        let image = this.resolveImage(options)
        let projectDir = path.resolve(options["project-dir"] as string)

        this.logger.info(
            "Starting API inside AWS Lambda runtime container (image: %s, handler: %s) ...",
            image, handler
        )

        this.lambdaContainer = new LambdaRuntimeContainer(this.logger, {
            image,
            handler,
            projectDir
        })

        await this.lambdaContainer.start()

        this.registerShutdownHandlers()
    }

    private resolveImage(options: any) {
        if (options.image) {
            return options.image as string
        }

        let nodeVersion = options["node-version"] as string

        if (!/^\d+$/.test(nodeVersion)) {
            throw new Error(
                `Invalid --node-version '${nodeVersion}' - expected a Node.js major version number, e.g. 26`
            )
        }

        return `public.ecr.aws/lambda/nodejs:${nodeVersion}`
    }

    private registerShutdownHandlers() {
        let onSignal = (signal: NodeJS.Signals) => {
            this.logger.warn("Received %s signal, removing Lambda runtime container ...", signal)
            this.lambdaContainer?.stopSync()

            // remove the handlers and restore the default signal behaviour
            // so that the process exits
            this.removeShutdownHandlers()

            process.kill(process.pid, signal)
        }

        process.on("SIGINT", onSignal)
        process.on("SIGTERM", onSignal)

        this.shutdownHandlers.push(
            { signal: "SIGINT", handler: onSignal },
            { signal: "SIGTERM", handler: onSignal }
        )
    }

    private removeShutdownHandlers() {
        this.shutdownHandlers.forEach(({ signal, handler }) => process.removeListener(signal, handler))
        this.shutdownHandlers = []
    }

    @timed
    private async handleHttpRequest(self: ApiConsoleApp, request: Request, response: Response, onError: NextFunction) {
        try {
            self.logger.debug("Mapping express request to AWS model")

            let apiRequestEvent = self.mapRequestToApiEvent(request)

            if (self.lambdaContainer) {
                let invocation = await self.lambdaContainer.invoke(apiRequestEvent)

                self.forwardLambdaInvocationResponse(invocation, response)
            } else {
                let apiResponse = await self.run(apiRequestEvent, {})

                self.forwardApiResponse(apiResponse, response)
            }
        } catch (ex) {
            onError(ex)
        }
    }

    private async runInContainer(request: ApiRequest) {
        let invocation = await this.lambdaContainer.invoke(request)

        return this.parseInvocationResponse(invocation)
    }

    private parseInvocationResponse(invocation: LambdaInvocationResponse): ApiResponse {
        let parsedResponse: any

        try {
            parsedResponse = JSON.parse(invocation.body)
        } catch {
            throw new Error(
                `Lambda runtime returned an invalid response (HTTP ${invocation.httpStatusCode}): ${invocation.body}`
            )
        }

        // the emulator returns HTTP 200 even when the handler throws,
        // the error is carried in the response body
        if (parsedResponse !== null && typeof parsedResponse === "object" &&
            (parsedResponse.errorMessage !== undefined || parsedResponse.errorType !== undefined)) {
            throw new Error(`Lambda handler error: ${parsedResponse.errorMessage ?? parsedResponse.errorType}`)
        }

        if (invocation.httpStatusCode !== 200 ||
            parsedResponse === null || typeof parsedResponse !== "object" ||
            typeof parsedResponse.statusCode !== "number") {
            throw new Error(
                `Lambda runtime invocation failed (HTTP ${invocation.httpStatusCode}): ${invocation.body}`
            )
        }

        return parsedResponse as ApiResponse
    }

    private forwardLambdaInvocationResponse(invocation: LambdaInvocationResponse, response: Response) {
        try {
            let apiResponse = this.parseInvocationResponse(invocation)

            this.forwardApiResponse(apiResponse, response)
        } catch (ex) {
            this.logger.error("Lambda invocation failed: %s", (ex as Error).message)

            response.status(500)
            response.contentType("application/json")
            response.send({
                error: "Lambda invocation failed",
                detail: (ex as Error).message
            })
        }
    }

    private mapRequestToApiEvent(request: Request): ApiRequest {
        let apiRequest = new ApiRequest()

        apiRequest.httpMethod = request.method
        apiRequest.path = request.path

        Object.keys(request.headers)
            .forEach(h => apiRequest.headers[h] = request.headers[h])
        Object.keys(request.query)
            .forEach(q => apiRequest.queryStringParameters[q] = request.query[q])

        if (!ApiConsoleApp.HTTP_METHODS_WITH_ENTITY.includes(request.method)) {
            // request HTTP method does not include a body
            return apiRequest
        }

        // read request body as a base64 string
        this.logger.debug("Reading request body as base64 string")

        let body = request.body as Buffer

        apiRequest.body = body.toString("base64")
        apiRequest.isBase64Encoded = true

        return apiRequest
    }

    private forwardApiResponse(apiResponse: ApiResponse, response: Response) {
        this.logger.debug("Mapping AWS response model to express response")

        let headers = apiResponse.headers

        response.status(apiResponse.statusCode)
        Object.keys(headers).forEach(h => response.header(h, headers[h]))

        if (apiResponse.isBase64Encoded) {
            response.contentType(
                apiResponse.headers["content-type"] || "application/octet-stream"
            )

            response.end(
                Buffer.from(apiResponse.body, "base64")
            )
        } else {
            response.send(apiResponse.body)
        }
    }
}