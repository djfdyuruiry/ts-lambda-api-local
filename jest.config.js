/** @type {import('ts-jest').JestConfigWithTsJest} */
module.exports = {
  testEnvironment: 'node',
  roots: ['<rootDir>/tests/js'],
  testMatch: ['**/*.tests.js', '**/*Tests.js'],
  // the test suites bind fixed localhost ports (8080/3669) and the container
  // suite starts AWS Lambda runtime containers, so test files must never run
  // in parallel
  maxWorkers: 1,
  coverageDirectory: 'coverage',
  transform: {
    '^.+\\.tsx?$': ['ts-jest', {}]
  },
  collectCoverageFrom: [
    'dist/**/*.js'
  ],
  coverageThreshold: {
    global: {
      branches: 70,
      functions: 70,
      lines: 70,
      statements: 70
    }
  },
  reporters: [
    'default',
    ['jest-junit', { outputDirectory: '.test_results', outputName: 'results.xml' }],
  ],
  globalSetup: '<rootDir>/scripts/globalSetup.cjs',
  setupFilesAfterEnv: ['<rootDir>/tests/js/setupJest.js']
}