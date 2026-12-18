# Changelog

## [1.2.1](https://github.com/launchdarkly/js-ai-sdk/compare/@launchdarkly/ai-litellm-messages-1.2.0...@launchdarkly/ai-litellm-messages-1.2.1) (2026-12-18)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @launchdarkly/ai-server bumped from ^1.3.0 to ^1.4.0

## [1.2.0](https://github.com/launchdarkly/js-ai-sdk/compare/@launchdarkly/ai-litellm-messages-1.1.1...@launchdarkly/ai-litellm-messages-1.2.0) (2026-12-17)


### Features

* **client:** report cancelled calls and the tokens a failed call spent ([#280](https://github.com/launchdarkly/js-ai-sdk/issues/280)) ([18c1689](https://github.com/launchdarkly/js-ai-sdk/commit/18c1689011eb2d8ab7dfd1e811a039843070a665))
* **langchain:** route Gemini configs to ChatGoogleGenerativeAI ([#257](https://github.com/launchdarkly/js-ai-sdk/issues/257)) ([e0d2eb4](https://github.com/launchdarkly/js-ai-sdk/commit/e0d2eb4fc0993a78ca78514411f49cc4d20506aa))
* report cache tokens in offline eval generation event usage ([#282](https://github.com/launchdarkly/js-ai-sdk/issues/282)) ([a43f4f4](https://github.com/launchdarkly/js-ai-sdk/commit/a43f4f44d9a6754ae84e34c7f776d9dec3705d05))
* **shadow-requests:** run shadow requests from config() ([#275](https://github.com/launchdarkly/js-ai-sdk/issues/275)) ([99b3032](https://github.com/launchdarkly/js-ai-sdk/commit/99b3032b830fcfdd2368289dc2b01bbb5c486c76))


### Bug Fixes

* mark failed tool spans with error.type tool_error ([#256](https://github.com/launchdarkly/js-ai-sdk/issues/256)) ([8a0b5da](https://github.com/launchdarkly/js-ai-sdk/commit/8a0b5da69c74a10138047bbbf4eddbaf74bb5586))
* warn when the OTel globals are unreadable and make @opentelemetry/api a peer dependency ([#260](https://github.com/launchdarkly/js-ai-sdk/issues/260)) ([4b472e3](https://github.com/launchdarkly/js-ai-sdk/commit/4b472e36a134a500c81d32d0226521693fd677f6))
* with Yarn or npm 6, add @opentelemetry/api to your application, because it is a required peer dependency ([#260](https://github.com/launchdarkly/js-ai-sdk/issues/260)) ([4b472e3](https://github.com/launchdarkly/js-ai-sdk/commit/4b472e36a134a500c81d32d0226521693fd677f6))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @launchdarkly/ai-server bumped from ^1.2.0 to ^1.3.0

## [1.1.1](https://github.com/launchdarkly/js-ai-sdk/compare/@launchdarkly/ai-litellm-messages-1.1.0...@launchdarkly/ai-litellm-messages-1.1.1) (2026-12-02)


### Bug Fixes

* write aws.bedrock as the Bedrock provider name in the Vercel and LiteLLM handlers ([#233](https://github.com/launchdarkly/js-ai-sdk/issues/233)) ([ba433d2](https://github.com/launchdarkly/js-ai-sdk/commit/ba433d29a7bf52a1348219e04e157234207f113b))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @launchdarkly/ai-server bumped from ^1.1.0 to ^1.2.0

## [1.1.0](https://github.com/launchdarkly/js-ai-sdk/compare/@launchdarkly/ai-litellm-messages-1.0.0...@launchdarkly/ai-litellm-messages-1.1.0) (2026-11-12)


### Features

* add maxRetries to the messages handler factories ([#165](https://github.com/launchdarkly/js-ai-sdk/issues/165)) ([e2e7135](https://github.com/launchdarkly/js-ai-sdk/commit/e2e7135ab1ec76986850856f140a3bacad38356d))


### Bug Fixes

* **litellm:** apply Bedrock cross-region inference-profile prefix from model.region ([#213](https://github.com/launchdarkly/js-ai-sdk/issues/213)) ([cf1696e](https://github.com/launchdarkly/js-ai-sdk/commit/cf1696e5a782abb48c34bf156b0d298d3887d3c6))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @launchdarkly/ai-server bumped from ^1.0.0 to ^1.1.0

## [1.0.0](https://github.com/launchdarkly/js-ai-sdk/compare/@launchdarkly/ai-litellm-messages-0.2.0...@launchdarkly/ai-litellm-messages-1.0.0) (2026-10-30)


### ⚠ BREAKING CHANGES

* **client:** conversation content is now captured on spans by default. To keep it off, call configure({ options: { captureContent: false } }) once at startup.
* **client:** createHandler returns a new wrapper function rather than adding providesFor to the function you pass and returning that same function. Use the handler createHandler returns; the function you passed in no longer carries providesFor.
* **SEC-9507:** enable Claude native tools only when the active variation attaches them
* **AIC-3598:** type toolHandlers on the handler contract; declare @langchain/anthropic ([#170](https://github.com/launchdarkly/js-ai-sdk/issues/170))

### Features

* **client:** capture conversation content on spans by default and add configure() ([d9c7fc3](https://github.com/launchdarkly/js-ai-sdk/commit/d9c7fc3cb76d16b0973724725f4e9b6d06d6a052))


### Bug Fixes

* **AIC-3573:** never send a NativeTool to the model as a function tool ([#194](https://github.com/launchdarkly/js-ai-sdk/issues/194)) ([ec43b85](https://github.com/launchdarkly/js-ai-sdk/commit/ec43b85cbafd6ab446771ea7a92a29bba27208e0))
* **AIC-3598:** type toolHandlers on the handler contract; declare @langchain/anthropic ([#170](https://github.com/launchdarkly/js-ai-sdk/issues/170)) ([c6c00fc](https://github.com/launchdarkly/js-ai-sdk/commit/c6c00fcbc31c62aad7aeefcadaaf1a1274d14207))
* **client:** return a new handler from createHandler instead of changing the function passed in ([d9c7fc3](https://github.com/launchdarkly/js-ai-sdk/commit/d9c7fc3cb76d16b0973724725f4e9b6d06d6a052))
* **SEC-9507:** dispatch litellm-messages tool calls only to tools offered for the request ([6926e8a](https://github.com/launchdarkly/js-ai-sdk/commit/6926e8a67f684bc4c40796392bb0d088e71e728e))
* **SEC-9507:** enable Claude native tools only when the active variation attaches them ([6926e8a](https://github.com/launchdarkly/js-ai-sdk/commit/6926e8a67f684bc4c40796392bb0d088e71e728e))
* **SEC-9507:** pass handlers only the tools attached to the active variation ([6926e8a](https://github.com/launchdarkly/js-ai-sdk/commit/6926e8a67f684bc4c40796392bb0d088e71e728e))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @launchdarkly/ai-server bumped from ^0.5.0 to ^1.0.0

## [0.2.0](https://github.com/launchdarkly/js-ai-sdk/compare/@launchdarkly/ai-litellm-messages-0.1.0...@launchdarkly/ai-litellm-messages-0.2.0) (2026-10-26)


### ⚠ BREAKING CHANGES

* forward the same model.parameters keys as the Python SDK ([#118](https://github.com/launchdarkly/js-ai-sdk/issues/118))

### Features

* add LiteLLM messages and agents integrations ([#75](https://github.com/launchdarkly/js-ai-sdk/issues/75)) ([127f156](https://github.com/launchdarkly/js-ai-sdk/commit/127f156bf38349ad86a2bb57144042d390fab5a9))


### Bug Fixes

* forward the same model.parameters keys as the Python SDK ([#118](https://github.com/launchdarkly/js-ai-sdk/issues/118)) ([f7883ce](https://github.com/launchdarkly/js-ai-sdk/commit/f7883cec93b05824cf772a790eee2d93c2246a1e))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @launchdarkly/ai-server bumped from ^0.4.0 to ^0.5.0
