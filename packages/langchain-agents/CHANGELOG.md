# Changelog

## [1.2.0](https://github.com/launchdarkly/js-ai-sdk/compare/@launchdarkly/ai-langchain-agents-1.1.0...@launchdarkly/ai-langchain-agents-1.2.0) (2026-12-22)


### Features

* **client:** resolve code-defined prompts and agents against their AI Config ([#277](https://github.com/launchdarkly/js-ai-sdk/issues/277)) ([51759b2](https://github.com/launchdarkly/js-ai-sdk/commit/51759b2872c888b2f8b73693694e2e9cb1fd1222))


### Bug Fixes

* **langchain-agents:** alias hyphenated tool names for Amazon Nova ([#276](https://github.com/launchdarkly/js-ai-sdk/issues/276)) ([3b366ff](https://github.com/launchdarkly/js-ai-sdk/commit/3b366ffd95b9697a9db25d038572ba88fde2ba4d))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @launchdarkly/ai-server bumped from ^1.3.0 to ^1.4.0

## [1.1.0](https://github.com/launchdarkly/js-ai-sdk/compare/@launchdarkly/ai-langchain-agents-1.0.2...@launchdarkly/ai-langchain-agents-1.1.0) (2026-12-17)


### Features

* **client:** report cancelled calls and the tokens a failed call spent ([#280](https://github.com/launchdarkly/js-ai-sdk/issues/280)) ([18c1689](https://github.com/launchdarkly/js-ai-sdk/commit/18c1689011eb2d8ab7dfd1e811a039843070a665))
* **langchain:** route Gemini configs to ChatGoogleGenerativeAI ([#257](https://github.com/launchdarkly/js-ai-sdk/issues/257)) ([e0d2eb4](https://github.com/launchdarkly/js-ai-sdk/commit/e0d2eb4fc0993a78ca78514411f49cc4d20506aa))
* report cache tokens in offline eval generation event usage ([#282](https://github.com/launchdarkly/js-ai-sdk/issues/282)) ([a43f4f4](https://github.com/launchdarkly/js-ai-sdk/commit/a43f4f44d9a6754ae84e34c7f776d9dec3705d05))
* **shadow-requests:** run shadow requests from config() ([#275](https://github.com/launchdarkly/js-ai-sdk/issues/275)) ([99b3032](https://github.com/launchdarkly/js-ai-sdk/commit/99b3032b830fcfdd2368289dc2b01bbb5c486c76))


### Bug Fixes

* mark failed tool spans with error.type tool_error ([#256](https://github.com/launchdarkly/js-ai-sdk/issues/256)) ([8a0b5da](https://github.com/launchdarkly/js-ai-sdk/commit/8a0b5da69c74a10138047bbbf4eddbaf74bb5586))
* track each native graph node under its own run id ([#274](https://github.com/launchdarkly/js-ai-sdk/issues/274)) ([fffd8af](https://github.com/launchdarkly/js-ai-sdk/commit/fffd8afa634b66045e45f583d33fc986fde8cf2b))
* warn when the OTel globals are unreadable and make @opentelemetry/api a peer dependency ([#260](https://github.com/launchdarkly/js-ai-sdk/issues/260)) ([4b472e3](https://github.com/launchdarkly/js-ai-sdk/commit/4b472e36a134a500c81d32d0226521693fd677f6))
* with Yarn or npm 6, add @opentelemetry/api to your application, because it is a required peer dependency ([#260](https://github.com/launchdarkly/js-ai-sdk/issues/260)) ([4b472e3](https://github.com/launchdarkly/js-ai-sdk/commit/4b472e36a134a500c81d32d0226521693fd677f6))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @launchdarkly/ai-server bumped from ^1.2.0 to ^1.3.0

## [1.0.2](https://github.com/launchdarkly/js-ai-sdk/compare/@launchdarkly/ai-langchain-agents-1.0.1...@launchdarkly/ai-langchain-agents-1.0.2) (2026-12-02)


### Bug Fixes

* **langchain:** stop forwarding camelCase model.parameters keys ([#236](https://github.com/launchdarkly/js-ai-sdk/issues/236)) ([cfd061f](https://github.com/launchdarkly/js-ai-sdk/commit/cfd061f5faac171fac287b9294d5d039c9e7631e))
* **langchain:** write aws.bedrock as the Bedrock provider name ([#219](https://github.com/launchdarkly/js-ai-sdk/issues/219)) ([d80b534](https://github.com/launchdarkly/js-ai-sdk/commit/d80b534983b906bf7b4d3c14aa7b3ad66c24de93))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @launchdarkly/ai-server bumped from ^1.1.0 to ^1.2.0

## [1.0.1](https://github.com/launchdarkly/js-ai-sdk/compare/@launchdarkly/ai-langchain-agents-1.0.0...@launchdarkly/ai-langchain-agents-1.0.1) (2026-11-12)


### Bug Fixes

* **tools:** resolve tool handlers by own name only ([#212](https://github.com/launchdarkly/js-ai-sdk/issues/212)) ([01bcb7c](https://github.com/launchdarkly/js-ai-sdk/commit/01bcb7c791ea67800c076492d3f3b4ecba88f34e))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @launchdarkly/ai-server bumped from ^1.0.0 to ^1.1.0

## [1.0.0](https://github.com/launchdarkly/js-ai-sdk/compare/@launchdarkly/ai-langchain-agents-0.5.0...@launchdarkly/ai-langchain-agents-1.0.0) (2026-10-30)


### ⚠ BREAKING CHANGES

* **client:** conversation content is now captured on spans by default. To keep it off, call configure({ options: { captureContent: false } }) once at startup.
* **client:** createHandler returns a new wrapper function rather than adding providesFor to the function you pass and returning that same function. Use the handler createHandler returns; the function you passed in no longer carries providesFor.
* **client:** add result variant and value to the feature_flag span event ([#186](https://github.com/launchdarkly/js-ai-sdk/issues/186))
* **AIC-3439:** let wildcard handlers accept only named providers ([#111](https://github.com/launchdarkly/js-ai-sdk/issues/111))
* **AIC-3598:** type toolHandlers on the handler contract; declare @langchain/anthropic ([#170](https://github.com/launchdarkly/js-ai-sdk/issues/170))

### Features

* **AIC-3439:** let wildcard handlers accept only named providers ([#111](https://github.com/launchdarkly/js-ai-sdk/issues/111)) ([9371975](https://github.com/launchdarkly/js-ai-sdk/commit/93719755d84df3923fa60e9ef687a96709cc438d))
* **client:** add result variant and value to the feature_flag span event ([#186](https://github.com/launchdarkly/js-ai-sdk/issues/186)) ([8dbe2ec](https://github.com/launchdarkly/js-ai-sdk/commit/8dbe2ec266d635464a41facfde924b0707f747aa))
* **client:** capture conversation content on spans by default and add configure() ([d9c7fc3](https://github.com/launchdarkly/js-ai-sdk/commit/d9c7fc3cb76d16b0973724725f4e9b6d06d6a052))


### Bug Fixes

* **AIC-3573:** never send a NativeTool to the model as a function tool ([#194](https://github.com/launchdarkly/js-ai-sdk/issues/194)) ([ec43b85](https://github.com/launchdarkly/js-ai-sdk/commit/ec43b85cbafd6ab446771ea7a92a29bba27208e0))
* **AIC-3592:** make native LangGraph hand-offs complete ([#192](https://github.com/launchdarkly/js-ai-sdk/issues/192)) ([025f2ce](https://github.com/launchdarkly/js-ai-sdk/commit/025f2cec4e1e8372fc470cb203e038a482bb9589))
* **AIC-3598:** type toolHandlers on the handler contract; declare @langchain/anthropic ([#170](https://github.com/launchdarkly/js-ai-sdk/issues/170)) ([c6c00fc](https://github.com/launchdarkly/js-ai-sdk/commit/c6c00fcbc31c62aad7aeefcadaaf1a1274d14207))
* **client:** return a new handler from createHandler instead of changing the function passed in ([d9c7fc3](https://github.com/launchdarkly/js-ai-sdk/commit/d9c7fc3cb76d16b0973724725f4e9b6d06d6a052))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @launchdarkly/ai-server bumped from ^0.5.0 to ^1.0.0

## [0.5.0](https://github.com/launchdarkly/js-ai-sdk/compare/@launchdarkly/ai-langchain-agents-0.4.0...@launchdarkly/ai-langchain-agents-0.5.0) (2026-10-26)


### ⚠ BREAKING CHANGES

* forward the same model.parameters keys as the Python SDK ([#118](https://github.com/launchdarkly/js-ai-sdk/issues/118))
* **client:** the client no longer loads .env. Add import 'dotenv/config' to your entrypoint (and install dotenv) if you relied on it.

### Features

* **AIC-3623:** evals from code ([#143](https://github.com/launchdarkly/js-ai-sdk/issues/143)) ([dc74b48](https://github.com/launchdarkly/js-ai-sdk/commit/dc74b488b5c4f9918650c92e86d4cf45742504c5))


### Bug Fixes

* **AIC-3577:** send object tool results to the model as JSON ([#146](https://github.com/launchdarkly/js-ai-sdk/issues/146)) ([be41d87](https://github.com/launchdarkly/js-ai-sdk/commit/be41d876056fe84883207cd3f3ca74f42aaa42a0))
* **client:** stop loading dotenv from library code ([#69](https://github.com/launchdarkly/js-ai-sdk/issues/69)) ([fea34f3](https://github.com/launchdarkly/js-ai-sdk/commit/fea34f309dba7f94264efaf0d065b9d80b29a8c2))
* forward the same model.parameters keys as the Python SDK ([#118](https://github.com/launchdarkly/js-ai-sdk/issues/118)) ([f7883ce](https://github.com/launchdarkly/js-ai-sdk/commit/f7883cec93b05824cf772a790eee2d93c2246a1e))
* give native graph spans their LaunchDarkly identity ([#101](https://github.com/launchdarkly/js-ai-sdk/issues/101)) ([4d97cfa](https://github.com/launchdarkly/js-ai-sdk/commit/4d97cfa4f81564f5389728dbd3e2d418e2f44f27))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @launchdarkly/ai-server bumped from ^0.4.0 to ^0.5.0

## [0.4.0](https://github.com/launchdarkly/js-ai-sdk/compare/@launchdarkly/ai-langchain-agents-0.3.0...@launchdarkly/ai-langchain-agents-0.4.0) (2026-10-09)


### Features

* **AIC-3211:** record each graph node as its own tracking event ([#91](https://github.com/launchdarkly/js-ai-sdk/issues/91)) ([2df2923](https://github.com/launchdarkly/js-ai-sdk/commit/2df2923cd6f831a6583c9747b0d17626189d292c))
* **AIC-3495:** record which public helpers an application calls ([#115](https://github.com/launchdarkly/js-ai-sdk/issues/115)) ([aeb4019](https://github.com/launchdarkly/js-ai-sdk/commit/aeb40190b237bb75f788c4c925008c2a9a856ab4))
* **build:** build the AI SDK like the other LaunchDarkly JS SDKs so CommonJS apps can load it (2/4) ([#77](https://github.com/launchdarkly/js-ai-sdk/issues/77)) ([2cda755](https://github.com/launchdarkly/js-ai-sdk/commit/2cda7551c8feb7e352040384befea2cd76cb5d94))


### Bug Fixes

* **deps:** depend on the @launchdarkly/ai-server release each package needs ([#119](https://github.com/launchdarkly/js-ai-sdk/issues/119)) ([9c2a56b](https://github.com/launchdarkly/js-ai-sdk/commit/9c2a56b27a309515032758f64c9c2c7c21477f33))
* **handlers:** camelize snake_case model.parameters for framework handlers ([75c6287](https://github.com/launchdarkly/js-ai-sdk/commit/75c6287ebdc4098df6722dfc76656b068e9a3985))
* **langchain:** forward only a per-model-class allowlist of constructor fields ([0990a51](https://github.com/launchdarkly/js-ai-sdk/commit/0990a51e54828c71639d59d5bc44d8653bbf81d7))
* **langchain:** stop forwarding additionalModelRequestFields to ChatBedrockConverse ([f6268fd](https://github.com/launchdarkly/js-ai-sdk/commit/f6268fdc2c186efd68f91831afba8224974b6bee))
* pass AI Config model parameters through to every provider handler ([#73](https://github.com/launchdarkly/js-ai-sdk/issues/73)) ([993225f](https://github.com/launchdarkly/js-ai-sdk/commit/993225f3d1cb46016d5f2a21394d5dd505e27e4a))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @launchdarkly/ai-server bumped from ^0.3.0 to ^0.4.0

## [0.3.0](https://github.com/launchdarkly/js-ai-sdk/compare/@launchdarkly/ai-langchain-agents-0.2.0...@launchdarkly/ai-langchain-agents-0.3.0) (2026-09-18)


### Features

* **AIC-3106:** add multimodal history support to graph().invoke() ([#18](https://github.com/launchdarkly/js-ai-sdk/issues/18)) ([9737530](https://github.com/launchdarkly/js-ai-sdk/commit/9737530fbd0610fbaebf3f36e3f0c5b2e7c5c834))
* **client:** stamp modelKey and modelVersion from _ldMeta on tracking events ([758fe7c](https://github.com/launchdarkly/js-ai-sdk/commit/758fe7c0730f8f285a28ea702a6e4c8d87033312))
* **client:** stamp modelKey and modelVersion from _ldMeta on tracking events ([#66](https://github.com/launchdarkly/js-ai-sdk/issues/66)) ([89e4f0e](https://github.com/launchdarkly/js-ai-sdk/commit/89e4f0e45570ccfc4606deb3284dbaa343481bbe))


### Bug Fixes

* **AIC-3382:** support Bedrock configs in LangChain handlers ([#72](https://github.com/launchdarkly/js-ai-sdk/issues/72)) ([a1487cf](https://github.com/launchdarkly/js-ai-sdk/commit/a1487cfd5379493e80ca34263121350a9d3d7156))
* **client:** harden model stamps, share node trackData builder, keep judge results from inheriting parent model identity ([d374962](https://github.com/launchdarkly/js-ai-sdk/commit/d374962bf01024d5e2a6f1f2c3f11aaaea7ee75e))
* extract LangChain content-block text and apply model parameters after eval ([#54](https://github.com/launchdarkly/js-ai-sdk/issues/54)) ([e34e779](https://github.com/launchdarkly/js-ai-sdk/commit/e34e779fd22181c7d455b696f44b1aa4523e76af))

## [0.2.0](https://github.com/launchdarkly/js-ai-sdk/compare/@launchdarkly/ai-langchain-agents-0.1.1...@launchdarkly/ai-langchain-agents-0.2.0) (2026-09-08)


### Features

* **AIC-3230:** emit evaluation context identity ([#47](https://github.com/launchdarkly/js-ai-sdk/issues/47)) ([45f585f](https://github.com/launchdarkly/js-ai-sdk/commit/45f585fd25d7ee0dc6ad58c55424b3835f98f693))
* emit $ld:ai:sdk:info event per AI package ([#43](https://github.com/launchdarkly/js-ai-sdk/issues/43)) ([ba09c09](https://github.com/launchdarkly/js-ai-sdk/commit/ba09c09590a00042cf2435debafac6d2f87ee1b2))
* emit evaluation context identity on feature_flag spans ([85fcae5](https://github.com/launchdarkly/js-ai-sdk/commit/85fcae5ace01b3c5de164600ccdffbadace10802))
* gate the judge explanation on captureContent ([e820247](https://github.com/launchdarkly/js-ai-sdk/commit/e82024744ec8eff0f9f41f8aededb5d97f3ba8e2))
* record judge scores as gen_ai.evaluation.result ([#27](https://github.com/launchdarkly/js-ai-sdk/issues/27)) ([a8d3bd5](https://github.com/launchdarkly/js-ai-sdk/commit/a8d3bd5b43da38696ea0c516ba26c8e760a4aab7))

## [0.1.1](https://github.com/launchdarkly/js-ai-sdk/compare/@launchdarkly/ai-langchain-agents-0.1.0...@launchdarkly/ai-langchain-agents-0.1.1) (2026-08-07)


### Bug Fixes

* add module docstrings to all packages ([b913a06](https://github.com/launchdarkly/js-ai-sdk/commit/b913a06101a4bbd857a59babab852ca6944d3dca))
* add module docstrings to all packages ([#14](https://github.com/launchdarkly/js-ai-sdk/issues/14)) ([56fec00](https://github.com/launchdarkly/js-ai-sdk/commit/56fec00c42c6f1586cec6a9683f038e52eade2a2))

## [0.1.0](https://github.com/launchdarkly/js-ai-sdk/compare/@launchdarkly/ai-langchain-agents-0.0.1...@launchdarkly/ai-langchain-agents-0.1.0) (2026-08-05)


### Features

* initial commit — LaunchDarkly AI SDK for TypeScript ([977dba8](https://github.com/launchdarkly/js-ai-sdk/commit/977dba849cf8d9636030b664f99c0a86da74c0d2))
* initial commit — LaunchDarkly AI SDK for TypeScript ([#1](https://github.com/launchdarkly/js-ai-sdk/issues/1)) ([947f5bb](https://github.com/launchdarkly/js-ai-sdk/commit/947f5bb0c79d64f7e36985e4501bfdcee25c0a48))

## Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).
