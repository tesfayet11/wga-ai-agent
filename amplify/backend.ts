import { defineBackend } from '@aws-amplify/backend';
import { Stack } from 'aws-cdk-lib';
import { PolicyStatement, Effect } from 'aws-cdk-lib/aws-iam';
import { auth } from './auth/resource.js';
import { data } from './data/resource.js';

const backend = defineBackend({
  auth,
  data,
});

// Let the kiosk (guest) and signed-in users synthesize speech with Amazon Polly.
// Only the SynthesizeSpeech action is granted.
const pollyPolicy = new PolicyStatement({
  effect: Effect.ALLOW,
  actions: ['polly:SynthesizeSpeech'],
  resources: ['*'],
});

backend.auth.resources.unauthenticatedUserIamRole.addToPrincipalPolicy(pollyPolicy);
backend.auth.resources.authenticatedUserIamRole.addToPrincipalPolicy(pollyPolicy);

// Members of the KIOSK group assume this group role (not the authenticated role),
// so it gets everything the kiosk pages need.
const kioskRole = backend.auth.resources.groups['KIOSK'].role;
const region = Stack.of(kioskRole).region;

kioskRole.addToPrincipalPolicy(pollyPolicy);

// Nova Sonic speech-to-speech. The bidirectional stream is authorized by
// bedrock:InvokeModel (there is no separate IAM action for it).
kioskRole.addToPrincipalPolicy(
  new PolicyStatement({
    effect: Effect.ALLOW,
    actions: ['bedrock:InvokeModel'],
    resources: [
      `arn:aws:bedrock:${region}::foundation-model/amazon.nova-2-sonic-v1:0`,
      `arn:aws:bedrock:${region}::foundation-model/amazon.nova-2-5-sonic`,
    ],
  })
);
