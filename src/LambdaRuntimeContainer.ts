import { execFile, execFileSync, spawn } from "child_process"
import { randomBytes } from "crypto"
import { existsSync } from "fs"
import * as path from "path"

import { ILogger } from "ts-lambda-api"

/**
 * Options for creating a [[LambdaRuntimeContainer]].
 */
export interface LambdaRuntimeContainerOptions {
    /**
     * Full reference of the Docker image to run,
     * e.g. `public.ecr.aws/lambda/nodejs:26`.
     */
    image: string
    /**
     * Lambda handler to invoke, e.g. `dist/lambda.handler`. The module
     * path is resolved relative to `projectDir` inside the container.
     */
    handler: string
    /**
     * Path to the project directory which is mounted at `/var/task`
     * inside the container.
     */
    projectDir: string
}

/**
 * Response to an invocation of a [[LambdaRuntimeContainer]].
 */
export interface LambdaInvocationResponse {
    /**
     * HTTP status code returned by the runtime interface emulator.
     *
     * Note that the emulator returns 200 even when the handler throws;
     * in that case the error is carried in the response body instead.
     */
    httpStatusCode: number
    /**
     * Raw response body from the runtime interface emulator, JSON text.
     */
    body: string
}

/**
 * Runs a Lambda handler inside the official AWS Lambda Node.js runtime
 * container and invokes it through the runtime interface emulator (RIE)
 * bundled with the image.
 *
 * The project directory is mounted at `/var/task`, exactly as a function
 * deployment package would be, and the handler is invoked with JSON events
 * posted to the emulator's invocation endpoint.
 */
export class LambdaRuntimeContainer {
    private static readonly CONTAINER_LABEL = "ts-lambda-api-local=managed"
    private static readonly CONTAINER_PORT = 8080
    private static readonly INVOCATION_PATH = "/2015-03-31/functions/function/invocations"
    private static readonly READY_ATTEMPTS = 30
    private static readonly READY_POLL_INTERVAL_MS = 1000
    private static readonly READ_REQUEST_TIMEOUT_MS = 2000
    private static readonly PORT_DISCOVERY_ATTEMPTS = 10
    private static readonly PORT_DISCOVERY_INTERVAL_MS = 500

    private readonly logger: ILogger
    private readonly options: LambdaRuntimeContainerOptions

    private containerName?: string
    private hostPort?: number

    /**
     * Create a new container manager.
     *
     * @param logger Logger for container lifecycle messages.
     * @param options Container options, see [[LambdaRuntimeContainerOptions]].
     */
    public constructor(logger: ILogger, options: LambdaRuntimeContainerOptions) {
        this.logger = logger
        this.options = options
    }

    /**
     * Base URL of the runtime interface emulator, only available
     * once [[start]] has completed.
     */
    public get baseUrl(): string {
        return `http://127.0.0.1:${this.hostPort}`
    }

    /**
     * URL of the emulator's function invocation endpoint, only available
     * once [[start]] has completed.
     */
    public get invocationUrl(): string {
        return `${this.baseUrl}${LambdaRuntimeContainer.INVOCATION_PATH}`
    }

    /**
     * Verifies the Docker environment and project directory, ensures the
     * runtime image is available, then starts the container and waits for
     * the runtime interface emulator to accept connections.
     */
    public async start() {
        this.verifyDockerAvailable()
        this.verifyProjectDirectory()
        this.verifyDependenciesInstalled()
        this.verifyHandlerModule()

        await this.ensureImageAvailable()

        this.containerName = `ts-lambda-api-local-${process.pid}-${randomBytes(3).toString("hex")}`

        this.logger.debug(
            "Starting Lambda runtime container %s (image: %s, handler: %s, project dir: %s)",
            this.containerName, this.options.image, this.options.handler, this.options.projectDir
        )

        await this.runDocker([
            "run", "-d",
            "--name", this.containerName,
            "--label", LambdaRuntimeContainer.CONTAINER_LABEL,
            "--mount", `type=bind,source=${this.options.projectDir},target=/var/task`,
            "--publish", `127.0.0.1::${LambdaRuntimeContainer.CONTAINER_PORT}`,
            this.options.image,
            this.options.handler
        ])

        this.hostPort = await this.discoverHostPort()

        await this.waitForEmulatorReady()

        this.logger.info(
            "Lambda runtime container started, invoking handler %s via emulator at %s",
            this.options.handler, this.invocationUrl
        )
    }

    /**
     * Stops the container and removes it, if it is running.
     */
    public async stop() {
        if (!this.containerName) {
            return
        }

        this.logger.debug("Removing Lambda runtime container %s", this.containerName)

        try {
            await this.runDocker(["rm", "-f", this.containerName])
        } catch (ex) {
            this.logger.warn("Failed to remove Lambda runtime container: %s", (ex as Error).message)
        }

        this.containerName = undefined
    }

    /**
     * Synchronous variant of [[stop]] for use in process signal handlers,
     * where an asynchronous removal may not complete before the process exits.
     */
    public stopSync() {
        if (!this.containerName) {
            return
        }

        try {
            execFileSync("docker", ["rm", "-f", this.containerName], { stdio: "ignore" })
        } catch {
            // best effort during shutdown
        }

        this.containerName = undefined
    }

    /**
     * Invokes the container's handler with the passed event, posting it
     * as JSON to the runtime interface emulator.
     *
     * @param event Lambda event object, JSON serialisable.
     * @returns The emulator's HTTP status and raw JSON response body.
     */
    public async invoke(event: unknown): Promise<LambdaInvocationResponse> {
        if (!this.hostPort) {
            throw new Error("Lambda runtime container has not been started")
        }

        this.logger.debug("Posting event to Lambda runtime emulator at %s", this.invocationUrl)

        let response = await fetch(this.invocationUrl, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(event)
        })

        let body = await response.text()

        return {
            httpStatusCode: response.status,
            body
        }
    }

    private verifyDockerAvailable() {
        try {
            execFileSync("docker", ["--version"], { stdio: "ignore" })
        } catch {
            throw new Error(
                "Docker was not found on PATH - Docker is required to run the AWS Lambda runtime container"
            )
        }
    }

    private verifyProjectDirectory() {
        if (!existsSync(this.options.projectDir)) {
            throw new Error(`Project directory does not exist: ${this.options.projectDir}`)
        }
    }

    private verifyDependenciesInstalled() {
        let packageJsonPath = path.join(this.options.projectDir, "package.json")
        let nodeModulesPath = path.join(this.options.projectDir, "node_modules")

        if (existsSync(packageJsonPath) && !existsSync(nodeModulesPath)) {
            throw new Error(
                `Dependencies are not installed in ${this.options.projectDir} - run npm install first`
            )
        }
    }

    private verifyHandlerModule() {
        let lastSeparatorIndex = this.options.handler.lastIndexOf(".")

        if (lastSeparatorIndex <= 0 || lastSeparatorIndex === this.options.handler.length - 1) {
            throw new Error(
                `Invalid handler '${this.options.handler}' - expected format <module path>.<function name>, e.g. dist/lambda.handler`
            )
        }

        let modulePath = this.options.handler.substring(0, lastSeparatorIndex)
        let moduleFilePath = path.join(this.options.projectDir, `${modulePath}.js`)

        if (!existsSync(moduleFilePath)) {
            throw new Error(
                `Handler module not found: ${moduleFilePath} - check the --handler argument and make sure the project is built`
            )
        }
    }

    private async ensureImageAvailable() {
        try {
            await this.runDocker(["image", "inspect", this.options.image])
            this.logger.debug("Runtime image %s is available locally", this.options.image)
            return
        } catch {
            // image not available locally, pull it
        }

        this.logger.info(
            "Pulling Lambda runtime image %s, this may take a few minutes the first time ...",
            this.options.image
        )

        await this.pullImage()
    }

    private async pullImage() {
        await new Promise<void>((resolve, reject) => {
            let child = spawn("docker", ["pull", this.options.image])

            let logChunk = (data: Buffer) => this.logger.debug("%s", data.toString().trimEnd())

            child.stdout.on("data", logChunk)
            child.stderr.on("data", logChunk)

            child.on("error", reject)

            child.on("close", (code) => {
                if (code === 0) {
                    resolve()
                } else {
                    reject(
                        new Error(
                            `Failed to pull image ${this.options.image} - ` +
                            "check the Node.js version is a supported AWS Lambda runtime (e.g. 18, 20, 22, 24, 26)"
                        )
                    )
                }
            })
        })
    }

    private async runDocker(args: string[]) {
        return await new Promise<string>((resolve, reject) => {
            execFile("docker", args, { maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
                if (error) {
                    let details = stderr.trim() || error.message
                    reject(new Error(`'docker ${args.join(" ")}' failed: ${details}`))
                    return
                }

                resolve(stdout)
            })
        })
    }

    private async discoverHostPort() {
        for (let attempt = 0; attempt < LambdaRuntimeContainer.PORT_DISCOVERY_ATTEMPTS; attempt++) {
            try {
                let output = await this.runDocker([
                    "port", this.containerName, `${LambdaRuntimeContainer.CONTAINER_PORT}/tcp`
                ])

                let port = output.trim().split(":").pop()

                if (port) {
                    return Number(port)
                }
            } catch {
                // port mapping not published yet
            }

            await LambdaRuntimeContainer.sleep(LambdaRuntimeContainer.PORT_DISCOVERY_INTERVAL_MS)
        }

        throw new Error(
            `Could not determine the emulator port of container ${this.containerName}`
        )
    }

    private async waitForEmulatorReady() {
        for (let attempt = 0; attempt < LambdaRuntimeContainer.READY_ATTEMPTS; attempt++) {
            try {
                // any HTTP response means the emulator is accepting connections
                await fetch(this.baseUrl, { signal: AbortSignal.timeout(LambdaRuntimeContainer.READ_REQUEST_TIMEOUT_MS) })
                return
            } catch {
                // emulator not listening yet
            }

            if (!(await this.isContainerRunning())) {
                let logs = await this.getContainerLogs()
                throw new Error(`Lambda runtime container exited unexpectedly:\n${logs}`)
            }

            await LambdaRuntimeContainer.sleep(LambdaRuntimeContainer.READY_POLL_INTERVAL_MS)
        }

        throw new Error(
            `Lambda runtime emulator did not become ready within ` +
            `${LambdaRuntimeContainer.READY_ATTEMPTS * LambdaRuntimeContainer.READY_POLL_INTERVAL_MS / 1000} seconds`
        )
    }

    private async isContainerRunning() {
        try {
            let status = await this.runDocker([
                "inspect", "-f", "{{.State.Running}}", this.containerName
            ])

            return status.trim() === "true"
        } catch {
            return false
        }
    }

    private async getContainerLogs() {
        try {
            return await this.runDocker(["logs", "--tail", "20", this.containerName])
        } catch (ex) {
            return `(unable to read container logs: ${(ex as Error).message})`
        }
    }

    private static sleep(milliseconds: number) {
        return new Promise<void>(resolve => setTimeout(resolve, milliseconds))
    }
}