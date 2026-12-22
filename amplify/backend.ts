import { defineBackend } from '@aws-amplify/backend';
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
