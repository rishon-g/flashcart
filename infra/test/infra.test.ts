import * as fs from 'fs';
import * as path from 'path';
import * as cdk from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { InfraStack } from '../lib/infra-stack';

let template: Template;

beforeAll(() => {
  // the stack bundles web/dist, so make an empty one if the frontend isn't built yet
  fs.mkdirSync(path.join(__dirname, '../../web/dist'), { recursive: true });

  const app = new cdk.App();
  template = Template.fromStack(new InfraStack(app, 'TestStack'));
});

test('Orders table is keyed on orderId and streams new images', () => {
  template.hasResourceProperties('AWS::DynamoDB::Table', {
    KeySchema: [{ AttributeName: 'orderId', KeyType: 'HASH' }],
    StreamSpecification: { StreamViewType: 'NEW_IMAGE' },
  });
});

test('Products table is keyed on productId', () => {
  template.hasResourceProperties('AWS::DynamoDB::Table', {
    KeySchema: [{ AttributeName: 'productId', KeyType: 'HASH' }],
  });
});

test('Outbox pipe forwards only INSERT events', () => {
  template.hasResourceProperties('AWS::Pipes::Pipe', {
    SourceParameters: {
      FilterCriteria: { Filters: [{ Pattern: '{ "eventName": ["INSERT"] }' }] },
    },
  });
});

test('Fulfillment queue dead-letters after 3 receives', () => {
  template.hasResourceProperties('AWS::SQS::Queue', {
    RedrivePolicy: { maxReceiveCount: 3 },
  });
});

test('Worker reports partial batch failures', () => {
  template.hasResourceProperties('AWS::Lambda::EventSourceMapping', {
    FunctionResponseTypes: ['ReportBatchItemFailures'],
  });
});

test('DLQ alarm notifies the alarm topic', () => {
  template.hasResourceProperties('AWS::CloudWatch::Alarm', {
    AlarmActions: [{ Ref: Match.stringLikeRegexp('AlarmTopic') }],
  });
});

test('API Lambda can read the admin token secret', () => {
  template.hasResourceProperties('AWS::Lambda::Function', {
    // a secret's Ref is its ARN, so this pins the variable to the stack's own generated token
    Environment: { Variables: Match.objectLike({ ADMIN_TOKEN_SECRET_ARN: { Ref: Match.stringLikeRegexp('^AdminTokenSecret') } }) },
  });
});

test('Only the API Lambda role is granted GetSecretValue on the admin token secret', () => {
  const readers = Object.values(template.findResources('AWS::IAM::Policy')).filter((policy) =>
    policy.Properties.PolicyDocument.Statement.some(
      (s: any) => ([] as string[]).concat(s.Action).includes('secretsmanager:GetSecretValue') &&
        /^AdminTokenSecret/.test(s.Resource?.Ref ?? ''),
    ),
  );
  expect(readers).toHaveLength(1);
  expect(readers[0].Properties.Roles).toEqual([{ Ref: expect.stringMatching(/^FlashCartApiLambdaServiceRole/) }]);
});

test('GitHub deploy role is not an administrator', () => {
  const roles = template.findResources('AWS::IAM::Role', {
    Properties: { Description: 'Role assumed by GitHub Actions to deploy the CDK app' },
  });
  const [role] = Object.values(roles);
  expect(role).toBeDefined();
  expect(JSON.stringify(role.Properties.ManagedPolicyArns ?? [])).not.toContain('AdministratorAccess');
});

test('GitHub deploy role can only be assumed from main of this repo', () => {
  template.hasResourceProperties('AWS::IAM::Role', {
    Description: 'Role assumed by GitHub Actions to deploy the CDK app',
    AssumeRolePolicyDocument: {
      Statement: [Match.objectLike({
        Condition: {
          StringEquals: Match.objectLike({
            'token.actions.githubusercontent.com:repository': 'rishon-g/flashcart',
            'token.actions.githubusercontent.com:ref': 'refs/heads/main',
          }),
        },
      })],
    },
  });
});

test('CloudFront redirects HTTP viewers to HTTPS', () => {
  template.hasResourceProperties('AWS::CloudFront::Distribution', {
    DistributionConfig: Match.objectLike({
      DefaultCacheBehavior: Match.objectLike({ ViewerProtocolPolicy: 'redirect-to-https' }),
      DefaultRootObject: 'index.html',
    }),
  });
});

test('Alarm topic gets an email subscription only when alertEmail is set', () => {
  template.resourceCountIs('AWS::SNS::Subscription', 0);

  const app = new cdk.App({ context: { alertEmail: 'ops@example.com' } });
  const withEmail = Template.fromStack(new InfraStack(app, 'AlertStack'));
  withEmail.hasResourceProperties('AWS::SNS::Subscription', {
    Protocol: 'email',
    Endpoint: 'ops@example.com',
  });
});

test('DLQ alarm fires as soon as one message is dead-lettered', () => {
  template.hasResourceProperties('AWS::CloudWatch::Alarm', {
    MetricName: 'ApproximateNumberOfMessagesVisible',
    Threshold: 1,
    EvaluationPeriods: 1,
    ComparisonOperator: 'GreaterThanOrEqualToThreshold',
  });
});

test('Both Lambdas run the arm64 bootstrap binary on provided.al2023', () => {
  // the deploy builds with GOOS=linux GOARCH=arm64 -o bootstrap, so these must match
  template.resourcePropertiesCountIs('AWS::Lambda::Function', {
    Runtime: 'provided.al2023',
    Architectures: ['arm64'],
    Handler: 'bootstrap',
  }, 2);
});

test('Both Go Lambdas are told the products and orders table names', () => {
  template.resourcePropertiesCountIs('AWS::Lambda::Function', {
    Environment: {
      Variables: Match.objectLike({
        PRODUCTS_TABLE: { Ref: Match.stringLikeRegexp('^ProductsTable') },
        ORDERS_TABLE: { Ref: Match.stringLikeRegexp('^OrdersTable') },
      }),
    },
  }, 2);
});

test('HTTP API sends every method and path to the API Lambda', () => {
  template.hasResourceProperties('AWS::ApiGatewayV2::Route', {
    RouteKey: 'ANY /{proxy+}',
    Target: Match.objectLike({ 'Fn::Join': Match.anyValue() }),
  });
  template.hasResourceProperties('AWS::ApiGatewayV2::Integration', {
    IntegrationType: 'AWS_PROXY',
    IntegrationUri: { 'Fn::GetAtt': [Match.stringLikeRegexp('FlashCartApiLambda'), 'Arn'] },
  });
});

test('HTTP API answers browser preflights for any origin, method and header', () => {
  template.hasResourceProperties('AWS::ApiGatewayV2::Api', {
    CorsConfiguration: { AllowOrigins: ['*'], AllowMethods: ['*'], AllowHeaders: ['*'] },
  });
});

test('Admin token secret is a generated 32-character token with no punctuation', () => {
  // the token is pasted into an HTTP header, so it must not need escaping
  template.hasResourceProperties('AWS::SecretsManager::Secret', {
    GenerateSecretString: { PasswordLength: 32, ExcludePunctuation: true },
  });
});

test('Both tables use on-demand billing so a sale spike is not throttled by provisioned capacity', () => {
  const tables = template.findResources('AWS::DynamoDB::Table');
  expect(Object.keys(tables)).toHaveLength(2);
  for (const table of Object.values(tables)) {
    expect(table.Properties.BillingMode).toBe('PAY_PER_REQUEST');
  }
});

test('Stack outputs the values the README says a deploy prints', () => {
  for (const name of ['ApiUrl', 'WebsiteUrl', 'AdminTokenSecretArn', 'AlarmTopicArn', 'GitHubRoleArn']) {
    template.hasOutput(name, { Value: Match.anyValue() });
  }
});

test('GitHub deploy role may only assume the CDK bootstrap roles', () => {
  const roleId = Object.keys(template.findResources('AWS::IAM::Role', {
    Properties: { Description: 'Role assumed by GitHub Actions to deploy the CDK app' },
  }))[0];
  const policies = Object.values(template.findResources('AWS::IAM::Policy', {
    Properties: { Roles: [{ Ref: roleId }] },
  }));
  expect(policies).toHaveLength(1);
  const statements = policies[0].Properties.PolicyDocument.Statement;
  expect(statements).toHaveLength(1);
  expect(statements[0].Action).toBe('sts:AssumeRole');
  expect(JSON.stringify(statements[0].Resource)).toContain(':role/cdk-*');
});

test('GitHub deploy role only trusts STS-audience tokens from the deploy.yml workflow on main', () => {
  template.hasResourceProperties('AWS::IAM::Role', {
    Description: 'Role assumed by GitHub Actions to deploy the CDK app',
    AssumeRolePolicyDocument: {
      Statement: [Match.objectLike({
        Condition: {
          StringEquals: Match.objectLike({
            'token.actions.githubusercontent.com:aud': 'sts.amazonaws.com',
            'token.actions.githubusercontent.com:job_workflow_ref': 'rishon-g/flashcart/.github/workflows/deploy.yml@refs/heads/main',
          }),
        },
      })],
    },
  });
});

test('Outbox pipe reads one new stream record at a time, since the worker parses one record per message', () => {
  template.hasResourceProperties('AWS::Pipes::Pipe', {
    SourceParameters: Match.objectLike({
      DynamoDBStreamParameters: { StartingPosition: 'LATEST', BatchSize: 1 },
    }),
  });
});

test('Outbox pipe carries the orders table stream to the fulfillment queue, not the DLQ', () => {
  template.hasResourceProperties('AWS::Pipes::Pipe', {
    Source: { 'Fn::GetAtt': [Match.stringLikeRegexp('^OrdersTable'), 'StreamArn'] },
    Target: { 'Fn::GetAtt': [Match.stringLikeRegexp('^FulfillmentQueue'), 'Arn'] },
  });
});

test('Outbox pipe runs as a role that may send to the fulfillment queue', () => {
  template.hasResourceProperties('AWS::Pipes::Pipe', {
    RoleArn: { 'Fn::GetAtt': [Match.stringLikeRegexp('^PipeRole'), 'Arn'] },
  });
  template.hasResourceProperties('AWS::IAM::Policy', {
    Roles: [{ Ref: Match.stringLikeRegexp('^PipeRole') }],
    PolicyDocument: {
      Statement: Match.arrayWith([
        Match.objectLike({
          Action: Match.arrayWith(['sqs:SendMessage']),
          Resource: { 'Fn::GetAtt': [Match.stringLikeRegexp('^FulfillmentQueue'), 'Arn'] },
        }),
      ]),
    },
  });
});

test('Only the worker Lambda consumes the fulfillment queue', () => {
  const mappings = Object.values(template.findResources('AWS::Lambda::EventSourceMapping'));
  expect(mappings).toHaveLength(1);
  expect(mappings[0].Properties.EventSourceArn['Fn::GetAtt'][0]).toMatch(/^FulfillmentQueue/);
  expect(mappings[0].Properties.FunctionName.Ref).toMatch(/^FlashCartWorkerLambda/);
});

test('Website deploy invalidates every CloudFront path so a new dashboard is served right away', () => {
  template.hasResourceProperties('Custom::CDKBucketDeployment', {
    DistributionId: { Ref: Match.stringLikeRegexp('^FlashCartDistribution') },
    DistributionPaths: ['/*'],
  });
});

test('Dashboard graphs the metrics the Lambdas emit under the FlashCart namespace', () => {
  const dashboards = Object.values(template.findResources('AWS::CloudWatch::Dashboard'));
  expect(dashboards).toHaveLength(1);
  const body = JSON.stringify(dashboards[0].Properties.DashboardBody);
  // names must match the logEMFMetric calls in backend/cmd/api and backend/cmd/worker
  for (const metric of ['OrdersPlaced', 'PaymentFailures', 'SoldOutRejections']) {
    expect(body).toContain(`[\\"FlashCart\\",\\"${metric}\\"`);
  }
});

test('Worker Lambda role may update both tables, since a refund restocks the product as it fails the order', () => {
  const policies = Object.entries(template.findResources('AWS::IAM::Policy'))
    .filter(([id]) => id.startsWith('FlashCartWorkerLambda'));
  expect(policies).toHaveLength(1);
  const asList = (x: any): any[] => (Array.isArray(x) ? x : [x]);
  const statements: any[] = policies[0][1].Properties.PolicyDocument.Statement;
  for (const table of ['ProductsTable', 'OrdersTable']) {
    const canUpdate = statements.some((s) =>
      asList(s.Action).includes('dynamodb:UpdateItem') &&
      asList(s.Resource).some((r) => r['Fn::GetAtt']?.[0]?.startsWith(table)));
    expect({ table, canUpdate }).toEqual({ table, canUpdate: true });
  }
});

test('Dashboard graphs the HTTP API latency at p50 and p99', () => {
  const dashboards = Object.values(template.findResources('AWS::CloudWatch::Dashboard'));
  expect(dashboards).toHaveLength(1);
  const body = JSON.stringify(dashboards[0].Properties.DashboardBody);
  expect(body).toContain('[\\"AWS/ApiGateway\\",\\"Latency\\",\\"ApiId\\",\\"",{"Ref":"FlashCartHttpApi');
  for (const stat of ['p50', 'p99']) {
    expect(body).toContain(`{\\"stat\\":\\"${stat}\\"}`);
  }
});

test('API Lambda gets 1024 MB, since Lambda scales CPU with memory and it serves the spike', () => {
  template.hasResourceProperties('AWS::Lambda::Function', {
    Environment: { Variables: Match.objectLike({ ADMIN_TOKEN_SECRET_ARN: Match.anyValue() }) },
    MemorySize: 1024,
  });
});

test('DLQ alarm watches the dead-letter queue, not the fulfillment queue', () => {
  template.hasResourceProperties('AWS::CloudWatch::Alarm', {
    Namespace: 'AWS/SQS',
    Dimensions: [{ Name: 'QueueName', Value: { 'Fn::GetAtt': [Match.stringLikeRegexp('^OrderDLQ'), 'QueueName'] } }],
  });
});

test('GitHub OIDC provider trusts GitHub Actions tokens issued for STS', () => {
  template.hasResourceProperties('Custom::AWSCDKOpenIdConnectProvider', {
    Url: 'https://token.actions.githubusercontent.com',
    ClientIDList: ['sts.amazonaws.com'],
  });
});

test('Tables and the website bucket are deleted with the stack, the bucket emptied first', () => {
  for (const type of ['AWS::DynamoDB::Table', 'AWS::S3::Bucket']) {
    for (const resource of Object.values(template.findResources(type))) {
      expect(resource.DeletionPolicy).toBe('Delete');
    }
  }
  template.resourceCountIs('Custom::S3AutoDeleteObjects', 1);
});

test('Website bucket lets only the CloudFront origin access identity read objects, never the public', () => {
  const statements = Object.values(template.findResources('AWS::S3::BucketPolicy'))
    .flatMap((policy: any) => policy.Properties.PolicyDocument.Statement);
  const reads = statements.filter((s: any) => [s.Action].flat().includes('s3:GetObject'));
  expect(reads).toHaveLength(1);
  expect(reads[0].Principal).toEqual({
    CanonicalUser: { 'Fn::GetAtt': [expect.stringMatching(/^FlashCartDistributionOrigin/), 'S3CanonicalUserId'] },
  });
  expect(statements.filter((s: any) => s.Principal === '*' || s.Principal?.AWS === '*')).toEqual([]);
});
