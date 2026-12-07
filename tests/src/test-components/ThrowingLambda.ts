// Lambda handler fixture which always throws, used by the container
// acceptance tests (tests/src/ContainerAcceptanceTests.ts) to verify
// the error mapping when a handler fails inside the runtime container.

export const handler = async (): Promise<never> => {
    throw new Error("handler exploded")
}