/**
 * What CDK sets on the functions, for the tests. Loaded by jest.config.js before every test
 * file, so it is in place before any Lambda module reads it at load, whatever the import order.
 */
process.env.TABLE_NAME = 'test-table';
process.env.BUCKET_NAME = 'test-bucket';
process.env.SEGMENTS_TABLE_NAME = 'test-segments';
process.env.USAGE_TABLE_NAME = 'test-usage';
process.env.VERIFIED_SEGMENTS_TABLE_NAME = 'test-verified';
process.env.PUBLIC_TILES_TABLE_NAME = 'test-tiles';
process.env.AWS_REGION = 'us-east-1';
// The SDK clients want credentials to exist; these never reach AWS (every call is mocked).
process.env.AWS_ACCESS_KEY_ID = 'test-access-key';
process.env.AWS_SECRET_ACCESS_KEY = 'test-secret';
