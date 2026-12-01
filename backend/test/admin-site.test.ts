import * as fs from 'fs';
import * as path from 'path';
import { App } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { ADMIN_SITE_CSP } from '../lib/admin-site';
import { ActivityStatsStack } from '../lib/activity-stats-stack';
import { STAGES } from '../lib/stage';

const template = Template.fromStack(
  new ActivityStatsStack(new App({ context: { 'aws:cdk:bundling-stacks': [] } }), 'TestAdminSite', {
    stage: STAGES.prod,
    alarmEmail: 'alerts@example.com',
    env: { account: '1'.repeat(12), region: 'us-east-2' },
  }),
);

const only = (type: string) => {
  const found = Object.entries(template.findResources(type));
  expect(found).toHaveLength(1);
  return { id: found[0][0], resource: found[0][1] };
};

describe('AdminSite', () => {
  test('the bucket is private and readable only by its own distribution, over HTTPS', () => {
    const distribution = only('AWS::CloudFront::Distribution');
    template.resourceCountIs('AWS::CloudFront::OriginAccessControl', 1);
    const bucketPolicy = Object.values(template.findResources('AWS::S3::BucketPolicy')).find((p) =>
      JSON.stringify(p).includes('cloudfront.amazonaws.com'),
    );
    expect(bucketPolicy).toBeDefined();
    const bucketId = bucketPolicy!.Properties.Bucket.Ref;
    expect(bucketId).toMatch(/^AdminSiteFiles/);
    template.hasResourceProperties('AWS::S3::Bucket', {
      PublicAccessBlockConfiguration: {
        BlockPublicAcls: true,
        BlockPublicPolicy: true,
        IgnorePublicAcls: true,
        RestrictPublicBuckets: true,
      },
    });
    const statements = bucketPolicy!.Properties.PolicyDocument.Statement;
    expect(statements).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ Effect: 'Deny', Condition: { Bool: { 'aws:SecureTransport': 'false' } } }),
      ]),
    );
    const cloudfrontReads = statements.filter((s: { Principal?: { Service?: string } }) => s.Principal?.Service === 'cloudfront.amazonaws.com');
    expect(cloudfrontReads).toHaveLength(1);
    expect(cloudfrontReads[0].Action).toBe('s3:GetObject');
    // Pinned to this one distribution, not any CloudFront distribution in AWS.
    expect(JSON.stringify(cloudfrontReads[0].Condition)).toContain(distribution.id);
    expect(JSON.stringify(cloudfrontReads[0].Resource)).toContain(bucketId);
    expect(JSON.stringify(cloudfrontReads[0].Resource)).toContain('/*');
    // No listing: a missing file must not reveal what else is in the bucket.
    expect(JSON.stringify(statements)).not.toContain('s3:ListBucket');
    // Nothing public.
    for (const s of statements) {
      if (s.Effect === 'Allow') expect(s.Principal).not.toBe('*');
    }
  });

  test('the origin reads through Origin Access Control, not the legacy identity', () => {
    const oac = only('AWS::CloudFront::OriginAccessControl');
    const origins = only('AWS::CloudFront::Distribution').resource.Properties.DistributionConfig.Origins;
    expect(origins).toHaveLength(1);
    expect(origins[0].OriginAccessControlId).toEqual({ 'Fn::GetAtt': [oac.id, 'Id'] });
    expect(origins[0].S3OriginConfig.OriginAccessIdentity).toBe('');
  });

  test('in prod the site bucket is deleted with the stack but the track bucket is kept', () => {
    const buckets = Object.entries(template.findResources('AWS::S3::Bucket'));
    expect(buckets).toHaveLength(2);
    const policyOf = (prefix: string) => buckets.find(([id]) => id.startsWith(prefix))![1].DeletionPolicy;
    expect(policyOf('Tracks')).toBe('Retain');
    expect(policyOf('AdminSiteFiles')).toBe('Delete');
  });

  test('the distribution is the cheapest kind, HTTPS only, without WAF, and hides S3 errors', () => {
    const config = only('AWS::CloudFront::Distribution').resource.Properties.DistributionConfig;
    expect(config.PriceClass).toBe('PriceClass_100');
    // Cost guards: WAF bills per hour and per rule, and access logs fill a bucket.
    expect(config.WebACLId).toBeUndefined();
    expect(config.Logging).toBeUndefined();
    expect(config.DefaultRootObject).toBe('index.html');
    expect(config.DefaultCacheBehavior.ViewerProtocolPolicy).toBe('redirect-to-https');
    expect(config.DefaultCacheBehavior.AllowedMethods).toEqual(['GET', 'HEAD']);
    expect(config.DefaultCacheBehavior.ResponseHeadersPolicyId).toEqual({ Ref: only('AWS::CloudFront::ResponseHeadersPolicy').id });
    for (const status of [403, 404]) {
      expect(config.CustomErrorResponses).toContainEqual({
        ErrorCode: status,
        ResponseCode: 404,
        ResponsePagePath: '/error.html',
        ErrorCachingMinTTL: 10,
      });
    }
  });

  test('every response carries the strict security headers', () => {
    template.hasResourceProperties('AWS::CloudFront::ResponseHeadersPolicy', {
      ResponseHeadersPolicyConfig: Match.objectLike({
        SecurityHeadersConfig: {
          ContentSecurityPolicy: { ContentSecurityPolicy: ADMIN_SITE_CSP, Override: true },
          StrictTransportSecurity: { AccessControlMaxAgeSec: 63072000, IncludeSubdomains: true, Override: true },
          FrameOptions: { FrameOption: 'DENY', Override: true },
          ContentTypeOptions: { Override: true },
          ReferrerPolicy: { ReferrerPolicy: 'no-referrer', Override: true },
        },
        CustomHeadersConfig: {
          Items: [
            { Header: 'X-Robots-Tag', Value: 'noindex, nofollow', Override: true },
            { Header: 'Permissions-Policy', Value: 'camera=(), microphone=(), geolocation=(), payment=()', Override: true },
            { Header: 'Cross-Origin-Opener-Policy', Value: 'same-origin', Override: true },
            { Header: 'Cross-Origin-Resource-Policy', Value: 'same-origin', Override: true },
          ],
        },
      }),
    });
    expect(ADMIN_SITE_CSP).toContain("default-src 'none'");
    expect(ADMIN_SITE_CSP).toContain("frame-ancestors 'none'");
    expect(ADMIN_SITE_CSP).not.toContain('unsafe-inline');
  });

  test('one deployment uploads the pages, always revalidated, and clears the cache', () => {
    const deploy = only('Custom::CDKBucketDeployment').resource.Properties;
    expect(deploy.Prune).toBe(true);
    expect(deploy.SystemMetadata).toEqual({ 'cache-control': 'no-cache' });
    expect(deploy.DistributionPaths).toEqual(['/*']);
    const url = JSON.stringify(template.findOutputs('AdminSiteUrl').AdminSiteUrl.Value);
    expect(url).toContain('https://');
    expect(url).toContain(only('AWS::CloudFront::Distribution').id);
    expect(url).toContain('DomainName');
  });

  test('the pages load nothing inline or from elsewhere, so the CSP never blocks them', () => {
    const dir = path.join(__dirname, '..', 'admin-site', 'public');
    const pages = fs
      .readdirSync(dir, { recursive: true, encoding: 'utf8' })
      .filter((f) => f.endsWith('.html'))
      .map((f) => f.replace(/\\/g, '/'));
    expect(pages).toEqual(expect.arrayContaining(['index.html', 'error.html']));
    const forbidden = [
      /<script(?![^>]*\ssrc=)[^>]*>/i, // inline script
      /<style/i,
      /\sstyle=/i,
      /\son[a-z]+=/i, // event handler attributes
      /https?:\/\//i, // anything from another site
      /javascript:/i,
      /<(iframe|form|object|embed|base)\b/i,
      /http-equiv/i,
    ];
    for (const page of pages) {
      const html = fs.readFileSync(path.join(dir, page), 'utf8');
      for (const pattern of forbidden) expect({ page, match: pattern.test(html) }).toEqual({ page, match: false });
    }
  });
});
