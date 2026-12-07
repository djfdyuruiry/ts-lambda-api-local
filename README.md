# ts-lambda-api-local

Extension module for the `ts-lambda-api` package which enables running lambda REST API's locally, using the official AWS Lambda runtime containers.

By default, your API is started inside the official AWS Lambda Node.js runtime container (`public.ecr.aws/lambda/nodejs`), and requests are passed to your Lambda function handler through the runtime interface emulator (RIE) bundled with the image. This is a good representation of how the API will behave once deployed to AWS Lambda.

This module also provides Swagger UI support, powered by the `swagger-ui-express` npm package.

[NPM Package](https://www.npmjs.com/package/ts-lambda-api-local)
[GitHub Repo](https://github.com/djfdyuruiry/ts-lambda-api-local/)

Read the full `typedoc` documentation: https://djfdyuruiry.github.io/ts-lambda-api-local/

---

## Requirements

----

- [Docker](https://www.docker.com/) installed and running, used to run the AWS Lambda runtime container.
- Your `ts-lambda-api` project built, with its dependencies installed (`npm install`).

---

## Getting Started

---

**Note: These steps modify an existing `ts-lambda-api` app. If you don't have one, see the package documentation.**

- Install this package and types for Node.js as dev dependencies:

```shell
npm install -D ts-lambda-api-local

# change this if using a different node runtime
npm install -D @types/node@^26.0.0
```

- Create a Lambda function handler file, the same one you would deploy to AWS. If you already have one, you can skip this step:
```typescript
import * as path from 'path'
import { AppConfig, ApiLambdaApp } from 'ts-lambda-api'

const appConfig = new AppConfig()

appConfig.base = '/api/v1'
appConfig.version = 'v1'

// if you use a different directory, point to it here instead of 'controllers'
const controllersPath = [path.join(__dirname, 'controllers')]

const app = new ApiLambdaApp(controllersPath, appConfig)

export const handler = app.createHandler()
```

- Create a new typescript file which starts the local console app:
```typescript
import * as path from 'path'
import { AppConfig } from 'ts-lambda-api'

import { ApiConsoleApp } from 'ts-lambda-api-local'

const appConfig = new AppConfig()

// the host side app config is only used for the Swagger UI and logging,
// the API itself is configured by your Lambda function handler
appConfig.base = '/api/v1'

// if you use a different directory, point to it here instead of 'controllers'
const controllersPath = [path.join(__dirname, 'controllers')]
let app = new ApiConsoleApp(controllersPath, appConfig)

app.runServer(process.argv)
```

- Compile your application and run the new JS file using Node.js, passing your Lambda function handler:

```shell
node console.js --handler dist/lambda.handler
```

The handler is specified using the standard AWS Lambda syntax of `<module path>.<function name>`, resolved relative to your project directory, which is mounted into the runtime container at `/var/task`.

- You can now call your API locally:

```
wget -qO - http://localhost:8080/api/v1/hello-world/
```

----

# Command Line Arguments

----

`ApiConsoleApp` supports several optional command line parameters.

- `-p` or `--port`: Port to listen on, defaults to `8080`
- `-h` or `--host`: Host to accept requests on, defaults to `*` (any hostname/ip)
- `-c` or `--cors-origin`: CORS origins to allow, defaults to `*` (any origin)
- `-H` or `--handler`: Your Lambda function handler, e.g. `dist/lambda.handler`. Required unless running with `--in-process`
- `-n` or `--node-version`: Node.js major version of the AWS Lambda runtime container to use, defaults to `26`
- `-d` or `--project-dir`: Project directory mounted into the runtime container, defaults to the current working directory
- `-i` or `--image`: Full reference of the Docker image to run, overrides `--node-version`, e.g. `public.ecr.aws/lambda/nodejs:24`
- `--in-process`: Run the API directly in this process using Express instead of inside the Lambda runtime container. Faster to start, but does not exercise your Lambda function handler, so is not a representative test of your deployed API

----

# AWS Lambda Runtime Container

----

When running against the runtime container (the default), the following happens:

1. Your project directory is mounted into the official AWS Lambda Node.js runtime container at `/var/task`, exactly as a function deployment package would be.
2. The runtime interface emulator (RIE) bundled with the image is started with your Lambda function handler.
3. Incoming HTTP requests are mapped to the AWS Lambda event format and posted to the emulator, which invokes your handler and returns the response.

All of your API configuration, such as auth filters and error interceptors, must live in your Lambda function handler, exactly as it is configured for deployment. The `appConfig` passed to `ApiConsoleApp` is only used for host side concerns such as the Swagger UI and logging.

Notes:

- The first run may take a few minutes while the runtime image is pulled from `public.ecr.aws`.
- The container caches your loaded code, so restart the console app after making changes to your project.
- If you use native Node.js modules, they must be built for the container's platform and architecture, the same requirement as deploying to AWS Lambda.
- Containers are removed automatically when the console app stops, including on `Ctrl+C`.

To run the API directly in this process instead, without Docker, pass `--in-process`. This mode is faster to start but does not exercise your Lambda function handler.

----

# Configuration

----

Both the `configureApp` and `configureApi` methods documented in `ts-lambda-api` are available in the `ApiConsoleApp` class, however note that when running against the Lambda runtime container these are not used to process requests, configure your Lambda function handler instead.

----

# Swagger UI

----

To enable the Swagger UI page, simply enable open-api in your application config. The interface will then be available from the `/swagger` endpoint. For example, if you configured your app like below:

```typescript
import * as path from 'path'
import { AppConfig } from 'ts-lambda-api'

import { ApiConsoleApp } from 'ts-lambda-api-local'

const appConfig = new AppConfig()

appConfig.base = '/api/v1'
appConfig.version = 'v1'
appConfig.openApi.enabled = true

// if you use a different directory, point to it here instead of 'controllers'
const controllersPath = [path.join(__dirname, 'controllers')]
let app = new ApiConsoleApp(controllersPath, appConfig)

app.runServer(process.argv)
```

Then, the Swagger UI interface will be available @ http://localhost:8080/api/v1/swagger

Note that your Lambda function handler must also enable open-api in its own app config, the OpenAPI specification is served by the API running inside the runtime container.

----

# Packaging for Release

----

When you are packing up your lambda API for release to AWS, ensure that you have installed this package as a development dependency only, otherwise it will significantly slow down and bloat your lambda.