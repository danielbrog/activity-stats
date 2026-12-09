import { DockerImage, Duration, RemovalPolicy, Stack } from 'aws-cdk-lib';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import { HttpOrigin, S3BucketOrigin } from 'aws-cdk-lib/aws-cloudfront-origins';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as s3 from 'aws-cdk-lib/aws-s3';
import { BucketDeployment, CacheControl, Source } from 'aws-cdk-lib/aws-s3-deployment';
import { Construct } from 'constructs';
import { ADMIN_SITE_DIR, BUNDLE_REV, buildAdminSite } from './admin-site-build';

/**
 * What the admin site's pages may load: only its own files, and fetch only from itself and the
 * Cognito sign-in host (`https://<prefix>.auth.<region>.amazoncognito.com`, for the token
 * exchange). The API is reached through the site's own `/admin/*` path, so connect-src
 * stays 'self'; a later slice adds the map tiles to img-src. Never 'unsafe-inline', data:
 * scripts or wildcards.
 */
export const adminSiteCsp = (signInUrl: string): string =>
  [
    "default-src 'none'",
    "script-src 'self'",
    "style-src 'self'",
    "img-src 'self'",
    `connect-src 'self' ${signInUrl}`,
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join('; ');

export interface AdminSiteProps {
  /** The admin pool: every account in it is an admin. */
  readonly userPool: cognito.IUserPool;
  /** The admin pool's sign-in page, `https://<prefix>.auth.<region>.amazoncognito.com`. */
  readonly signInUrl: string;
  /** The HTTP API's host, `<apiId>.execute-api.<region>.amazonaws.com`: `/admin/*` goes there. */
  readonly apiDomainName: string;
}

/**
 * The admin-only website for segment review: a private bucket of static files served by
 * CloudFront, with strict security headers, and a sign-in client on the admin pool. The address
 * is public; the pages are protected by signing in, not by being hard to find.
 *
 * `/admin/*` on the same address goes to the API, so the page calls it same-origin: no CORS, and
 * connect-src stays 'self'. That's a convenience, not a boundary: the API's own address still
 * works, and the admin authorizer is what keeps riders out.
 *
 * The files are built from git (admin-site/src bundled by esbuild, plus admin-site/public), so
 * the bucket is emptied and deleted with the stack in every stage. Billed per request, within CloudFront's free tier.
 */
export class AdminSite extends Construct {
  /** `https://<id>.cloudfront.net`, with no trailing slash. */
  readonly url: string;
  /** The CloudFront domain, `<id>.cloudfront.net`. */
  readonly domainName: string;
  /** The `AdminWeb` sign-in client: the admin routes' authorizer accepts only its tokens. */
  readonly client: cognito.IUserPoolClient;

  constructor(scope: Construct, id: string, props: AdminSiteProps) {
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
        contentSecurityPolicy: { contentSecurityPolicy: adminSiteCsp(props.signInUrl), override: true },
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
    // It covers the whole distribution, API replies included: admin routes never answer 403,
    // and use 404 only for "no such route".
    const notFound = (httpStatus: number): cloudfront.ErrorResponse => ({
      httpStatus,
      responseHttpStatus: 404,
      responsePagePath: '/error.html',
      ttl: Duration.seconds(10),
    });
    // CloudFront keeps these errors for 10 seconds by default, whatever the cache policy, and the
    // admin routes' cache key has no query string or token: one bad cursor's 400 or a passing
    // 500 would be served to every call. Never keep them. (404 above stays at 10 s: for the API
    // it means "no such route", which depends only on the path, so it's the same for everyone.)
    const notKept = (httpStatus: number): cloudfront.ErrorResponse => ({ httpStatus, ttl: Duration.seconds(0) });

    // The admin routes: every viewer header except Host (so Authorization reaches the API, and
    // CloudFront sets Host to the API's own), every query string (the cursor), no cookies. CDK
    // refuses Authorization in a header allow-list, so it's "all but Host".
    const toApi = new cloudfront.OriginRequestPolicy(this, 'ToApi', {
      comment: 'Admin site to the API: viewer headers except Host, query strings, no cookies',
      headerBehavior: cloudfront.OriginRequestHeaderBehavior.denyList('Host'),
      queryStringBehavior: cloudfront.OriginRequestQueryStringBehavior.all(),
      cookieBehavior: cloudfront.OriginRequestCookieBehavior.none(),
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
      additionalBehaviors: {
        '/admin/*': {
          // HTTPS and TLS 1.2 to the API (HttpOrigin's defaults).
          origin: new HttpOrigin(props.apiDomainName),
          // Refused, not redirected: a token is never sent over plain HTTP first.
          viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.HTTPS_ONLY,
          // Approve and reject are POSTs, and CloudFront's only set with POST is all seven
          // methods. The others reach the API but match no route (404); the authorizer still
          // gates every route.
          allowedMethods: cloudfront.AllowedMethods.ALLOW_ALL,
          cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
          originRequestPolicy: toApi,
          responseHeadersPolicy: headers,
        },
      },
      defaultRootObject: 'index.html',
      errorResponses: [notFound(403), notFound(404), ...[400, 405, 414, 416, 500, 501, 502, 503, 504].map(notKept)],
      priceClass: cloudfront.PriceClass.PRICE_CLASS_100,
      httpVersion: cloudfront.HttpVersion.HTTP2_AND_3,
    });

    const url = `https://${distribution.distributionDomainName}`;
    // The site's own sign-in client: a public client (a web page can't keep a secret) using the
    // code flow on the hosted sign-in page. Cognito doesn't require PKCE; the page always sends
    // it, but the real defence is that codes only ever return to this exact HTTPS address.
    // No password or SRP flows, and the refresh token is the shortest Cognito allows (the page
    // throws it away). The API's admin authorizer accepts tokens from this client only.
    const client = new cognito.UserPoolClient(this, 'Client', {
      userPool: props.userPool,
      userPoolClientName: 'AdminWeb',
      generateSecret: false,
      authFlows: { user: false, userPassword: false, userSrp: false, custom: false, adminUserPassword: false },
      oAuth: {
        flows: { authorizationCodeGrant: true },
        scopes: [cognito.OAuthScope.OPENID, cognito.OAuthScope.EMAIL],
        callbackUrls: [`${url}/`],
        logoutUrls: [`${url}/`],
      },
      supportedIdentityProviders: [cognito.UserPoolClientIdentityProvider.COGNITO],
      preventUserExistenceErrors: true,
      enableTokenRevocation: true,
      accessTokenValidity: Duration.hours(1),
      idTokenValidity: Duration.hours(1),
      refreshTokenValidity: Duration.minutes(60),
    });

    // The only deployment into this bucket: with prune, a second one would delete these files.
    // config.json tells the page where to sign in (none of it is secret). no-cache makes browsers
    // check for a new copy on every load. CloudFront still keeps each file for the cache
    // policy's 1-second minimum; the invalidation makes a deploy show at once regardless.
    new BucketDeployment(this, 'Deploy', {
      sources: [
        // The whole admin-site folder, not just public/: the upload is skipped unless the
        // asset hash changes, and the hash comes from this folder's files, so src/ must be in it.
        Source.asset(ADMIN_SITE_DIR, {
          bundling: {
            // Never used: the local build always runs, and a failure throws instead of
            // falling back to Docker.
            image: DockerImage.fromRegistry('admin-site-builds-locally'),
            environment: { BUNDLE_REV },
            local: {
              tryBundle(outputDir: string) {
                buildAdminSite(outputDir);
                return true;
              },
            },
          },
        }),
        Source.jsonData('config.json', {
          region: Stack.of(this).region,
          clientId: client.userPoolClientId,
          signInUrl: props.signInUrl,
          redirectUri: `${url}/`,
        }),
      ],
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
    this.url = url;
    this.client = client;
  }
}
