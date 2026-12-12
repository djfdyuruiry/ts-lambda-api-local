#!/usr/bin/env bash
resultsDir=".test_results"
mkdir -p "${resultsDir}"

# ts-lambda-api's ControllerLoader loads controllers with dynamic import(),
# which requires this flag when code runs inside jest's VM context. It must be
# set before jest starts: jest forks its test workers before running
# globalSetup, and NODE_OPTIONS is only read at process startup.
NODE_OPTIONS="--experimental-vm-modules" npx jest --coverage --ci 2>&1
exitCode=$?

if [ $exitCode -eq 0 ]; then
    echo
    echo "========================================="
    echo "All tests passed!"
    if [ -f "coverage/index.html" ]; then
        echo "Coverage report: coverage/index.html"
    fi
    if [ -f "${resultsDir}/results.xml" ]; then
        echo "JUnit report: ${resultsDir}/results.xml"
    fi
    echo "========================================="
fi

exit ${exitCode}