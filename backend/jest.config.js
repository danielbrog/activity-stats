/** Unit tests for the Lambda functions and the stack. Run with `npm test`. */
module.exports = {
  testEnvironment: 'node',
  roots: ['<rootDir>/test'],
  testMatch: ['**/*.test.ts'],
  setupFiles: ['<rootDir>/test/env.ts'],
  transform: { '^.+\\.tsx?$': 'ts-jest' },
};
