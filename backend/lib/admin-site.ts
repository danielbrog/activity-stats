import * as path from 'path';
import { Duration, RemovalPolicy } from 'aws-cdk-lib';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import { S3BucketOrigin } from 'aws-cdk-lib/aws-cloudfront-origins';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as s3 from 'aws-cdk-lib/aws-s3';
import { BucketDeployment, CacheControl, Source } from 'aws-cdk-lib/aws-s3-deployment';
import { Construct } from 'constructs';

/**
 * What the admin site's pages may load: only its own files. Later slices add the exact Cognito
 * and API hosts to connect-src and the map tiles to img-src; never 'unsafe-inline' or data: scripts.
 */
export const ADMIN_SITE_CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self'",
  "connect-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ');

/**
 * The admin-only website (plans: segment review): a private bucket of static files served by
 * CloudFront, with strict security headers. The address is public; the pages are protected by
 * signing in (from slice 2), not by being hard to find.
 *
 * The files come from git (admin-site/public), so the bucket is emptied and deleted with the
 * stack in every stage. Billed per request, within CloudFront's free tier.
 */
export class AdminSite extends Construct {
  /** `https://<id>.cloudfront.net`, with no trailing slash. */
  readonly url: string;
  /** The CloudFront domain, for the sign-in callback and CORS in later slices. */
  readonly domainName: string;

  constructor(scope: Construct, id: string) {
    super(scope, id);

    const bucket = new s3.Bucket(this, 'Files', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      objectOwnership: s3.ObjectOwnership.BUCKET_OWNER_ENFORCED,
      removalPolicy: RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
    });

    const headers = new cloudfront.ResponseHeadersPolicy(this, 'Headers', {
      comment: 'Admin site: strict CSP, HSTS, no framing, no referrer',
      securityHeadersBehavior: {
        contentSecurityPolicy: { contentSecurityPolicy: ADMIN_SITE_CSP, override: true },
        strictTransportSecurity: { accessControlMaxAge: Duration.days(730), includeSubdomains: true, override: true },
        frameOptions: { frameOption: cloudfront.HeadersFrameOption.DENY, override: true },
        contentTypeOptions: { override: true },
        referrerPolicy: { referrerPolicy: cloudfront.HeadersReferrerPolicy.NO_REFERRER, override: true },
      },
      customHeadersBehavior: {
        customHeaders: [
          { header: 'X-Robots-Tag', value: 'noindex, nofollow', override: true },
          { header: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=(), payment=()', override: true },
          { header: 'Cross-Origin-Opener-Policy', value: 'same-origin', override: true },
          { header: 'Cross-Origin-Resource-Policy', value: 'same-origin', override: true },
        ],
      },
    });

    // Unknown paths get our own small page, not S3's error XML (the bucket can't be listed, so
    // S3 answers 403 for a missing file). This also hides real 403s: if `/` itself shows
    // "Not found", check the Origin Access Control and the bucket policy.
    const notFound = (httpStatus: number): cloudfront.ErrorResponse => ({
      httpStatus,
      responseHttpStatus: 404,
      responsePagePath: '/error.html',
      ttl: Duration.seconds(10),
    });
    const distribution = new cloudfront.Distribution(this, 'Distribution', {
      comment: 'Activity Stats admin site',
      defaultBehavior: {
        // Origin Access Control: only this distribution may read the bucket.
        origin: S3BucketOrigin.withOriginAccessControl(bucket),
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        allowedMethods: cloudfront.AllowedMethods.ALLOW_GET_HEAD,
        cachePolicy: cloudfront.CachePolicy.CACHING_OPTIMIZED,
        responseHeadersPolicy: headers,
      },
      defaultRootObject: 'index.html',
      errorResponses: [notFound(403), notFound(404)],
      priceClass: cloudfront.PriceClass.PRICE_CLASS_100,
      httpVersion: cloudfront.HttpVersion.HTTP2_AND_3,
    });

    // The only deployment into this bucket: with prune, a second one would delete these files.
    // Later slices add their files (and config.json) to `sources`. no-cache makes browsers
    // check for a new copy on every load. CloudFront still keeps each file for the cache
    // policy's 1-second minimum; the invalidation makes a deploy show at once regardless.
    new BucketDeployment(this, 'Deploy', {
      sources: [Source.asset(path.join(__dirname, '..', 'admin-site', 'public'))],
      destinationBucket: bucket,
      prune: true,
      cacheControl: [CacheControl.noCache()],
      distribution,
      distributionPaths: ['/*'],
      logGroup: new logs.LogGroup(this, 'DeployLogs', {
        retention: logs.RetentionDays.ONE_MONTH,
        removalPolicy: RemovalPolicy.DESTROY,
      }),
    });

    this.domainName = distribution.distributionDomainName;
    this.url = `https://${distribution.distributionDomainName}`;
  }
}
