# Changelog

## [1.2.1](https://github.com/launchdarkly/js-ai-sdk/compare/@launchdarkly/ai-vercel-messages-1.2.0...@launchdarkly/ai-vercel-messages-1.2.1) (2026-12-22)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @launchdarkly/ai-server bumped from ^1.3.0 to ^1.4.0

## [1.2.0](https://github.com/launchdarkly/js-ai-sdk/compare/@launchdarkly/ai-vercel-messages-1.1.1...@launchdarkly/ai-vercel-messages-1.2.0) (2026-12-17)


### Features

* **client:** report cancelled calls and the tokens a failed call spent ([#280](https://github.com/launchdarkly/js-ai-sdk/issues/280)) ([18c1689](https://github.com/launchdarkly/js-ai-sdk/commit/18c1689011eb2d8ab7dfd1e811a039843070a665))
* **langchain:** route Gemini configs to ChatGoogleGenerativeAI ([#257](https://github.com/launchdarkly/js-ai-sdk/issues/257)) ([e0d2eb4](https://github.com/launchdarkly/js-ai-sdk/commit/e0d2eb4fc0993a78ca78514411f49cc4d20506aa))
* report cache tokens in offline eval generation event usage ([#282](https://github.com/launchdarkly/js-ai-sdk/issues/282)) ([a43f4f4](https://github.com/launchdarkly/js-ai-sdk/commit/a43f4f44d9a6754ae84e34c7f776d9dec3705d05))
* **shadow-requests:** run shadow requests from config() ([#275](https://github.com/launchdarkly/js-ai-sdk/issues/275)) ([99b3032](https://github.com/launchdarkly/js-ai-sdk/commit/99b3032b830fcfdd2368289dc2b01bbb5c486c76))


### Bug Fixes

* mark failed tool spans with error.type tool_error ([#256](https://github.com/launchdarkly/js-ai-sdk/issues/256)) ([8a0b5da](https://github.com/launchdarkly/js-ai-sdk/commit/8a0b5da69c74a10138047bbbf4eddbaf74bb5586))
* **vercel-messages:** carry Bedrock model.region to the AI Gateway and map full Bedrock ids ([#214](https://github.com/launchdarkly/js-ai-sdk/issues/214)) ([da3075e](https://github.com/launchdarkly/js-ai-sdk/commit/da3075ee8844812053a9b36fd3c5921543a50c49))
* warn when the OTel globals are unreadable and make @opentelemetry/api a peer dependency ([#260](https://github.com/launchdarkly/js-ai-sdk/issues/260)) ([4b472e3](https://github.com/launchdarkly/js-ai-sdk/commit/4b472e36a134a500c81d32d0226521693fd677f6))
* with Yarn or npm 6, add @opentelemetry/api to your application, because it is a required peer dependency ([#260](https://github.com/launchdarkly/js-ai-sdk/issues/260)) ([4b472e3](https://github.com/launchdarkly/js-ai-sdk/commit/4b472e36a134a500c81d32d0226521693fd677f6))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @launchdarkly/ai-server bumped from ^1.2.0 to ^1.3.0

## [1.1.1](https://github.com/launchdarkly/js-ai-sdk/compare/@launchdarkly/ai-vercel-messages-1.1.0...@launchdarkly/ai-vercel-messages-1.1.1) (2026-12-02)


### Bug Fixes

* write aws.bedrock as the Bedrock provider name in the Vercel and LiteLLM handlers ([#233](https://github.com/launchdarkly/js-ai-sdk/issues/233)) ([ba433d2](https://github.com/launchdarkly/js-ai-sdk/commit/ba433d29a7bf52a1348219e04e157234207f113b))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @launchdarkly/ai-server bumped from ^1.1.0 to ^1.2.0

## [1.1.0](https://github.com/launchdarkly/js-ai-sdk/compare/@launchdarkly/ai-vercel-messages-1.0.0...@launchdarkly/ai-vercel-messages-1.1.0) (2026-11-12)


### Features

* add maxRetries to the messages handler factories ([#165](https://github.com/launchdarkly/js-ai-sdk/issues/165)) ([e2e7135](https://github.com/launchdarkly/js-ai-sdk/commit/e2e7135ab1ec76986850856f140a3bacad38356d))


### Bug Fixes

* **tools:** resolve tool handlers by own name only ([#212](https://github.com/launchdarkly/js-ai-sdk/issues/212)) ([01bcb7c](https://github.com/launchdarkly/js-ai-sdk/commit/01bcb7c791ea67800c076492d3f3b4ecba88f34e))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @launchdarkly/ai-server bumped from ^1.0.0 to ^1.1.0

## [1.0.0](https://github.com/launchdarkly/js-ai-sdk/compare/@launchdarkly/ai-vercel-messages-0.3.0...@launchdarkly/ai-vercel-messages-1.0.0) (2026-10-30)


### ⚠ BREAKING CHANGES

* **client:** conversation content is now captured on spans by default. To keep it off, call configure({ options: { captureContent: false } }) once at startup.
* **client:** createHandler returns a new wrapper function rather than adding providesFor to the function you pass and returning that same function. Use the handler createHandler returns; the function you passed in no longer carries providesFor.

### Features

* **client:** capture conversation content on spans by default and add configure() ([d9c7fc3](https://github.com/launchdarkly/js-ai-sdk/commit/d9c7fc3cb76d16b0973724725f4e9b6d06d6a052))


### Bug Fixes

* **AIC-3573:** never send a NativeTool to the model as a function tool ([#194](https://github.com/launchdarkly/js-ai-sdk/issues/194)) ([ec43b85](https://github.com/launchdarkly/js-ai-sdk/commit/ec43b85cbafd6ab446771ea7a92a29bba27208e0))
* **client:** return a new handler from createHandler instead of changing the function passed in ([d9c7fc3](https://github.com/launchdarkly/js-ai-sdk/commit/d9c7fc3cb76d16b0973724725f4e9b6d06d6a052))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @launchdarkly/ai-server bumped from ^0.5.0 to ^1.0.0

## [0.3.0](https://github.com/launchdarkly/js-ai-sdk/compare/@launchdarkly/ai-vercel-messages-0.2.0...@launchdarkly/ai-vercel-messages-0.3.0) (2026-10-26)


### ⚠ BREAKING CHANGES

* forward the same model.parameters keys as the Python SDK ([#118](https://github.com/launchdarkly/js-ai-sdk/issues/118))

### Features

* **AIC-3623:** evals from code ([#143](https://github.com/launchdarkly/js-ai-sdk/issues/143)) ([dc74b48](https://github.com/launchdarkly/js-ai-sdk/commit/dc74b488b5c4f9918650c92e86d4cf45742504c5))


### Bug Fixes

* forward the same model.parameters keys as the Python SDK ([#118](https://github.com/launchdarkly/js-ai-sdk/issues/118)) ([f7883ce](https://github.com/launchdarkly/js-ai-sdk/commit/f7883cec93b05824cf772a790eee2d93c2246a1e))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @launchdarkly/ai-server bumped from ^0.4.0 to ^0.5.0

## [0.2.0](https://github.com/launchdarkly/js-ai-sdk/compare/@launchdarkly/ai-vercel-messages-0.1.0...@launchdarkly/ai-vercel-messages-0.2.0) (2026-10-09)


### Features

* **AIC-3408:** add Vercel AI SDK messages and agents adapters ([#83](https://github.com/launchdarkly/js-ai-sdk/issues/83)) ([7d08c9c](https://github.com/launchdarkly/js-ai-sdk/commit/7d08c9c955b1d6320effce74153d4185d6cfc9c9))
* **AIC-3495:** record which public helpers an application calls ([#115](https://github.com/launchdarkly/js-ai-sdk/issues/115)) ([aeb4019](https://github.com/launchdarkly/js-ai-sdk/commit/aeb40190b237bb75f788c4c925008c2a9a856ab4))


### Bug Fixes

* **deps:** depend on the @launchdarkly/ai-server release each package needs ([#119](https://github.com/launchdarkly/js-ai-sdk/issues/119)) ([9c2a56b](https://github.com/launchdarkly/js-ai-sdk/commit/9c2a56b27a309515032758f64c9c2c7c21477f33))
* **langchain:** stop forwarding additionalModelRequestFields to ChatBedrockConverse ([f6268fd](https://github.com/launchdarkly/js-ai-sdk/commit/f6268fdc2c186efd68f91831afba8224974b6bee))
* pass AI Config model parameters through to every provider handler ([#73](https://github.com/launchdarkly/js-ai-sdk/issues/73)) ([993225f](https://github.com/launchdarkly/js-ai-sdk/commit/993225f3d1cb46016d5f2a21394d5dd505e27e4a))
* **vercel-messages:** map model.parameters onto AI SDK call settings ([d2a52ae](https://github.com/launchdarkly/js-ai-sdk/commit/d2a52ae1a89569f6fff7b1219b4c18bb458cb84c))
* **vercel:** never forward headers, providerOptions, maxRetries or timeout from model.parameters ([0a616fb](https://github.com/launchdarkly/js-ai-sdk/commit/0a616fbfe6b7fcd3600f71da60959db935dca104))
* **vercel:** send image content as AI SDK file parts ([#99](https://github.com/launchdarkly/js-ai-sdk/issues/99)) ([2856abc](https://github.com/launchdarkly/js-ai-sdk/commit/2856abc20fbc86b5e1b97656f587dc15e485a907))
* **vercel:** tag vercelEvaluate spans with run identity ([#100](https://github.com/launchdarkly/js-ai-sdk/issues/100)) ([d32bede](https://github.com/launchdarkly/js-ai-sdk/commit/d32bedefc6d0693dad9b4e5a734f4c29f7859c12))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @launchdarkly/ai-server bumped from ^0.3.0 to ^0.4.0
