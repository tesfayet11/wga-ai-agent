import { type ClientSchema, a, defineData } from "@aws-amplify/backend";
import { WGA_SYSTEM_PROMPT } from "./wga-knowledge";

// Claude Sonnet 5.x is not yet enabled on the AWS account. Once it is, switch to
// { resourcePath: "global.anthropic.claude-sonnet-5-6" }.
const AI_MODEL = a.ai.model("Claude Sonnet 4.6");

const schema = a.schema({
  // Streaming multi-turn chat for signed-in users (office kiosk, staff).
  chat: a
    .conversation({
      aiModel: AI_MODEL,
      systemPrompt: WGA_SYSTEM_PROMPT,
      inferenceConfiguration: {
        temperature: 0.3,
        maxTokens: 1000,
      },
    })
    .authorization((allow) => allow.owner()),

  // Single request/response for anonymous website visitors.
  askWga: a
    .generation({
      aiModel: AI_MODEL,
      systemPrompt: WGA_SYSTEM_PROMPT,
      inferenceConfiguration: {
        temperature: 0.3,
        maxTokens: 800,
      },
    })
    .arguments({
      question: a.string().required(),
      history: a.string(),
    })
    .returns(
      a.customType({
        answer: a.string(),
      })
    )
    .authorization((allow) => [allow.guest(), allow.authenticated()]),

  // Greetings shown on the office TV, managed by admins.
  WelcomeMessage: a
    .model({
      title: a.string().required(),
      message: a.string(),
      guestName: a.string(),
      startsAt: a.datetime(),
      endsAt: a.datetime(),
      active: a.boolean().default(true),
    })
    .authorization((allow) => [
      allow.guest().to(["read"]),
      allow.authenticated().to(["read"]),
      allow.group("ADMINS"),
    ]),
});

export type Schema = ClientSchema<typeof schema>;

export const data = defineData({
  schema,
  authorizationModes: {
    defaultAuthorizationMode: "userPool",
  },
});
