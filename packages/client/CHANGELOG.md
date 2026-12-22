# Changelog

## [1.4.0](https://github.com/launchdarkly/js-ai-sdk/compare/@launchdarkly/ai-server-1.3.0...@launchdarkly/ai-server-1.4.0) (2026-12-22)


### Features

* **client:** resolve code-defined prompts and agents against their AI Config ([#277](https://github.com/launchdarkly/js-ai-sdk/issues/277)) ([51759b2](https://github.com/launchdarkly/js-ai-sdk/commit/51759b2872c888b2f8b73693694e2e9cb1fd1222))
* **google-adk-agents:** add the Google ADK agents handler ([#86](https://github.com/launchdarkly/js-ai-sdk/issues/86)) ([3e28954](https://github.com/launchdarkly/js-ai-sdk/commit/3e28954dd40d48aebc8c2ecf189c6fb17fdaed8b))


### Bug Fixes

* **client:** drop a shadow's events once its client is replaced ([#284](https://github.com/launchdarkly/js-ai-sdk/issues/284)) ([5b4032e](https://github.com/launchdarkly/js-ai-sdk/commit/5b4032e4af55fa8366f38bcc551a90d047fa75c9))

## [1.3.0](https://github.com/launchdarkly/js-ai-sdk/compare/@launchdarkly/ai-server-1.2.0...@launchdarkly/ai-server-1.3.0) (2026-12-17)


### Features

* add Bedrock messages and Strands agents handlers ([#269](https://github.com/launchdarkly/js-ai-sdk/issues/269)) ([5156f52](https://github.com/launchdarkly/js-ai-sdk/commit/5156f5286f087055c88f3d4fa83960e117f2dca3))
* add launchdarkly.environment.id to every root span, shadows included ([#266](https://github.com/launchdarkly/js-ai-sdk/issues/266)) ([17c924d](https://github.com/launchdarkly/js-ai-sdk/commit/17c924d68000b4f8a7fbd3bade7f15854bc7ac71))
* **client:** report cancelled calls and the tokens a failed call spent ([#280](https://github.com/launchdarkly/js-ai-sdk/issues/280)) ([18c1689](https://github.com/launchdarkly/js-ai-sdk/commit/18c1689011eb2d8ab7dfd1e811a039843070a665))
* **evaluations:** support github sourced evaluation runs ([#268](https://github.com/launchdarkly/js-ai-sdk/issues/268)) ([1e294b7](https://github.com/launchdarkly/js-ai-sdk/commit/1e294b7eb79f8d6a1f41cd267d55d733d6513697))
* **langchain:** route Gemini configs to ChatGoogleGenerativeAI ([#257](https://github.com/launchdarkly/js-ai-sdk/issues/257)) ([e0d2eb4](https://github.com/launchdarkly/js-ai-sdk/commit/e0d2eb4fc0993a78ca78514411f49cc4d20506aa))
* report cache tokens in offline eval generation event usage ([#282](https://github.com/launchdarkly/js-ai-sdk/issues/282)) ([a43f4f4](https://github.com/launchdarkly/js-ai-sdk/commit/a43f4f44d9a6754ae84e34c7f776d9dec3705d05))
* **shadow-requests:** run shadow requests from config() ([#275](https://github.com/launchdarkly/js-ai-sdk/issues/275)) ([99b3032](https://github.com/launchdarkly/js-ai-sdk/commit/99b3032b830fcfdd2368289dc2b01bbb5c486c76))


### Bug Fixes

* **client:** skip null tool span payloads and fall back on unencodable values ([#255](https://github.com/launchdarkly/js-ai-sdk/issues/255)) ([5d0e1cf](https://github.com/launchdarkly/js-ai-sdk/commit/5d0e1cfcec346589fb08d3e54cc25e9274adf603))
* mark failed tool spans with error.type tool_error ([#256](https://github.com/launchdarkly/js-ai-sdk/issues/256)) ([8a0b5da](https://github.com/launchdarkly/js-ai-sdk/commit/8a0b5da69c74a10138047bbbf4eddbaf74bb5586))
* warn when the OTel globals are unreadable and make @opentelemetry/api a peer dependency ([#260](https://github.com/launchdarkly/js-ai-sdk/issues/260)) ([4b472e3](https://github.com/launchdarkly/js-ai-sdk/commit/4b472e36a134a500c81d32d0226521693fd677f6))
* with Yarn or npm 6, add @opentelemetry/api to your application, because it is a required peer dependency ([#260](https://github.com/launchdarkly/js-ai-sdk/issues/260)) ([4b472e3](https://github.com/launchdarkly/js-ai-sdk/commit/4b472e36a134a500c81d32d0226521693fd677f6))

## [1.2.0](https://github.com/launchdarkly/js-ai-sdk/compare/@launchdarkly/ai-server-1.1.0...@launchdarkly/ai-server-1.2.0) (2026-12-02)


### Experimental

* **shadow-requests:** run judges on shadow responses ([#244](https://github.com/launchdarkly/js-ai-sdk/issues/244)) ([9ac08cc](https://github.com/launchdarkly/js-ai-sdk/commit/9ac08cc0f1e58ca1581c34765116cc3716fe5c21))
* **shadow-requests:** send shadow events under $ld:ai-shadow:* keys ([#254](https://github.com/launchdarkly/js-ai-sdk/issues/254)) ([93e9b1f](https://github.com/launchdarkly/js-ai-sdk/commit/93e9b1f944a57908753ee3977fbbb89737106992))


### Features

* **evaluations:** reconcile offline evaluations by key ([#206](https://github.com/launchdarkly/js-ai-sdk/issues/206)) ([0841a50](https://github.com/launchdarkly/js-ai-sdk/commit/0841a507631ba97e140c16eba68fb2dfde10fc9b))


### Bug Fixes

* **evaluations:** retry the reconcile PATCH on transient failures ([#248](https://github.com/launchdarkly/js-ai-sdk/issues/248)) ([554bedc](https://github.com/launchdarkly/js-ai-sdk/commit/554bedc1b7cf3da9538e1b6945164b5cdbbb1249))
* **langchain:** write aws.bedrock as the Bedrock provider name ([#219](https://github.com/launchdarkly/js-ai-sdk/issues/219)) ([d80b534](https://github.com/launchdarkly/js-ai-sdk/commit/d80b534983b906bf7b4d3c14aa7b3ad66c24de93))

## [1.1.0](https://github.com/launchdarkly/js-ai-sdk/compare/@launchdarkly/ai-server-1.0.0...@launchdarkly/ai-server-1.1.0) (2026-11-12)


### Experimental

* **shadow-requests:** add experimental shadowConfig wrapper ([#195](https://github.com/launchdarkly/js-ai-sdk/issues/195)) ([4b08a98](https://github.com/launchdarkly/js-ai-sdk/commit/4b08a98275cdac9d57e06ef44007fd80395d05d3))


### Features

* add maxRetries to the messages handler factories ([#165](https://github.com/launchdarkly/js-ai-sdk/issues/165)) ([e2e7135](https://github.com/launchdarkly/js-ai-sdk/commit/e2e7135ab1ec76986850856f140a3bacad38356d))
* **evaluations:** `Judge` and `Scorer` default `passRateThreshold` to 0.95 again, so a run where some rows fail can now pass; set it to 1.0 to require every row to pass ([04202a3](https://github.com/launchdarkly/js-ai-sdk/commit/04202a320ea942de2d316dca6e586c3c848220b4))
* **evaluations:** return tool errors to the model and mark eval spans for viewers ([#203](https://github.com/launchdarkly/js-ai-sdk/issues/203)) ([954fc69](https://github.com/launchdarkly/js-ai-sdk/commit/954fc69599c6ded72f35c24b729e3e32a57086aa))
* **evaluations:** return verdicts for evaluations from code ([04202a3](https://github.com/launchdarkly/js-ai-sdk/commit/04202a320ea942de2d316dca6e586c3c848220b4))


### Bug Fixes

* **lifecycle:** claim the in-flight init before a passed client's telemetry setup ([#207](https://github.com/launchdarkly/js-ai-sdk/issues/207)) ([054148c](https://github.com/launchdarkly/js-ai-sdk/commit/054148ce55019f1a2d86190a07dd815d218baa6b))
* **tools:** resolve tool handlers by own name only ([#212](https://github.com/launchdarkly/js-ai-sdk/issues/212)) ([01bcb7c](https://github.com/launchdarkly/js-ai-sdk/commit/01bcb7c791ea67800c076492d3f3b4ecba88f34e))

## [1.0.0](https://github.com/launchdarkly/js-ai-sdk/compare/@launchdarkly/ai-server-0.5.0...@launchdarkly/ai-server-1.0.0) (2026-10-30)


### ⚠ BREAKING CHANGES

* **client:** conversation content is now captured on spans by default. To keep it off, call configure({ options: { captureContent: false } }) once at startup.
* **client:** createHandler returns a new wrapper function rather than adding providesFor to the function you pass and returning that same function. Use the handler createHandler returns; the function you passed in no longer carries providesFor.
* **client:** add result variant and value to the feature_flag span event ([#186](https://github.com/launchdarkly/js-ai-sdk/issues/186))
* **AIC-3439:** let wildcard handlers accept only named providers ([#111](https://github.com/launchdarkly/js-ai-sdk/issues/111))
* **SEC-9507:** enable Claude native tools only when the active variation attaches them
* **evaluations:** export each offline row as one trace ([#175](https://github.com/launchdarkly/js-ai-sdk/issues/175))
* **evaluations:** promote Evaluations from Code to core ([#181](https://github.com/launchdarkly/js-ai-sdk/issues/181))
* **evaluations:** remove default pass rate threshold ([#184](https://github.com/launchdarkly/js-ai-sdk/issues/184))
* **client:** spans carry launchdarkly.project_id instead of highlight.project_id
* **AIC-3687:** rename createOpenAIAgentHandler to createOpenAIAgentsHandler ([#174](https://github.com/launchdarkly/js-ai-sdk/issues/174))
* **AIC-3686:** rename the LangChain and OpenAI messages factories to *MessagesHandler ([#173](https://github.com/launchdarkly/js-ai-sdk/issues/173))
* **skills:** rename FDv2SkillStore to LaunchDarklySkillStore ([#172](https://github.com/launchdarkly/js-ai-sdk/issues/172))
* **AIC-3598:** type toolHandlers on the handler contract; declare @langchain/anthropic ([#170](https://github.com/launchdarkly/js-ai-sdk/issues/170))

### Features

* **AIC-3439:** let wildcard handlers accept only named providers ([#111](https://github.com/launchdarkly/js-ai-sdk/issues/111)) ([9371975](https://github.com/launchdarkly/js-ai-sdk/commit/93719755d84df3923fa60e9ef687a96709cc438d))
* **AIC-3686:** rename the LangChain and OpenAI messages factories to *MessagesHandler ([#173](https://github.com/launchdarkly/js-ai-sdk/issues/173)) ([15a0d37](https://github.com/launchdarkly/js-ai-sdk/commit/15a0d377c74268f3045d219173b31faaba2fdbe8))
* **AIC-3687:** rename createOpenAIAgentHandler to createOpenAIAgentsHandler ([#174](https://github.com/launchdarkly/js-ai-sdk/issues/174)) ([cfba4d2](https://github.com/launchdarkly/js-ai-sdk/commit/cfba4d206d0ce977ccbcc68f4e31c98b70a808e0))
* **client:** add result variant and value to the feature_flag span event ([#186](https://github.com/launchdarkly/js-ai-sdk/issues/186)) ([8dbe2ec](https://github.com/launchdarkly/js-ai-sdk/commit/8dbe2ec266d635464a41facfde924b0707f747aa))
* **client:** capture conversation content on spans by default and add configure() ([d9c7fc3](https://github.com/launchdarkly/js-ai-sdk/commit/d9c7fc3cb76d16b0973724725f4e9b6d06d6a052))
* **client:** point judge spans at the run they graded ([#200](https://github.com/launchdarkly/js-ai-sdk/issues/200)) ([ba9c936](https://github.com/launchdarkly/js-ai-sdk/commit/ba9c936546bde25593b7a7b4b93ccbcb10f88f84))
* **evaluations:** export each offline row as one trace ([#175](https://github.com/launchdarkly/js-ai-sdk/issues/175)) ([05a7eb1](https://github.com/launchdarkly/js-ai-sdk/commit/05a7eb1ae428f9db2fb0fb8670f539a56ea4600f))
* **evaluations:** promote Evaluations from Code to core ([#181](https://github.com/launchdarkly/js-ai-sdk/issues/181)) ([676a2ed](https://github.com/launchdarkly/js-ai-sdk/commit/676a2ed4e628e88b24d3bd183461dc09c74b1028))
* **evaluations:** remove default pass rate threshold ([#184](https://github.com/launchdarkly/js-ai-sdk/issues/184)) ([f3a3e37](https://github.com/launchdarkly/js-ai-sdk/commit/f3a3e371927be11e566d3177bd8c56968b2bd0f3))
* **skills:** give Claude Agents runs the skills attached to their variation ([#136](https://github.com/launchdarkly/js-ai-sdk/issues/136)) ([df16ba0](https://github.com/launchdarkly/js-ai-sdk/commit/df16ba0823d093231e523a95c1c7180cc5de805f))
* **skills:** rename FDv2SkillStore to LaunchDarklySkillStore ([#172](https://github.com/launchdarkly/js-ai-sdk/issues/172)) ([d3e7c5f](https://github.com/launchdarkly/js-ai-sdk/commit/d3e7c5f88ae000da3a40be7eb97bac1f98169db2))


### Bug Fixes

* **AIC-3573:** never send a NativeTool to the model as a function tool ([#194](https://github.com/launchdarkly/js-ai-sdk/issues/194)) ([ec43b85](https://github.com/launchdarkly/js-ai-sdk/commit/ec43b85cbafd6ab446771ea7a92a29bba27208e0))
* **AIC-3598:** type toolHandlers on the handler contract; declare @langchain/anthropic ([#170](https://github.com/launchdarkly/js-ai-sdk/issues/170)) ([c6c00fc](https://github.com/launchdarkly/js-ai-sdk/commit/c6c00fcbc31c62aad7aeefcadaaf1a1274d14207))
* **AIC-3601:** stop multi-edge routing text from asking a router for a final answer ([#177](https://github.com/launchdarkly/js-ai-sdk/issues/177)) ([10cce54](https://github.com/launchdarkly/js-ai-sdk/commit/10cce54d91f72f86efc0d141004aa305fac7b9e1))
* **client:** return a new handler from createHandler instead of changing the function passed in ([d9c7fc3](https://github.com/launchdarkly/js-ai-sdk/commit/d9c7fc3cb76d16b0973724725f4e9b6d06d6a052))
* **client:** stamp launchdarkly.project_id on the telemetry resource ([#176](https://github.com/launchdarkly/js-ai-sdk/issues/176)) ([93fb412](https://github.com/launchdarkly/js-ai-sdk/commit/93fb412e794bd7019404d5b12c7087bfaab71670))
* **evaluations:** update stale test import ([#189](https://github.com/launchdarkly/js-ai-sdk/issues/189)) ([f4d8083](https://github.com/launchdarkly/js-ai-sdk/commit/f4d8083590d915d5fb8d0e0f77d841d5dcd73526))
* **evaluations:** warn once when a scorer returns an invalid score ([#199](https://github.com/launchdarkly/js-ai-sdk/issues/199)) ([f43c888](https://github.com/launchdarkly/js-ai-sdk/commit/f43c88877bd01d9b0f7ce81ed87680be030dfb19))
* **graph:** report a node's own judge scores on its node_done stream event ([#182](https://github.com/launchdarkly/js-ai-sdk/issues/182)) ([1230f02](https://github.com/launchdarkly/js-ai-sdk/commit/1230f02b57a77f9f1e6f3a4e5fe8f1c012ce214c))
* **SEC-9507:** dispatch litellm-messages tool calls only to tools offered for the request ([6926e8a](https://github.com/launchdarkly/js-ai-sdk/commit/6926e8a67f684bc4c40796392bb0d088e71e728e))
* **SEC-9507:** enable Claude native tools only when the active variation attaches them ([6926e8a](https://github.com/launchdarkly/js-ai-sdk/commit/6926e8a67f684bc4c40796392bb0d088e71e728e))
* **SEC-9507:** pass handlers only the tools attached to the active variation ([6926e8a](https://github.com/launchdarkly/js-ai-sdk/commit/6926e8a67f684bc4c40796392bb0d088e71e728e))

## [0.5.0](https://github.com/launchdarkly/js-ai-sdk/compare/@launchdarkly/ai-server-0.4.0...@launchdarkly/ai-server-0.5.0) (2026-10-26)


### ⚠ BREAKING CHANGES

* **skills:** promote Agent Skills to core ([#159](https://github.com/launchdarkly/js-ai-sdk/issues/159))
* forward the same model.parameters keys as the Python SDK ([#118](https://github.com/launchdarkly/js-ai-sdk/issues/118))
* **client:** the client no longer loads .env. Add import 'dotenv/config' to your entrypoint (and install dotenv) if you relied on it.

### Experimental

* **evaluations:** hash eventId and contentHash as RFC 8785 canonical JSON, the same in every SDK ([c971649](https://github.com/launchdarkly/js-ai-sdk/commit/c97164991ee5b070c0d2a2970fadf74d63b3d5fb))
* **evaluations:** Set JSON as standard for output to pass to judge ([#152](https://github.com/launchdarkly/js-ai-sdk/issues/152)) ([330da44](https://github.com/launchdarkly/js-ai-sdk/commit/330da44f899ea2581d1af10f7448ac7c89e1ca07))


### Features

* **AIC-3534:** add a TypeSafe Jev judge handler ([#122](https://github.com/launchdarkly/js-ai-sdk/issues/122)) ([0c1d6b7](https://github.com/launchdarkly/js-ai-sdk/commit/0c1d6b73261a17b83d11d29a28fcaa8facc11fc6))
* **AIC-3623:** evals from code ([#143](https://github.com/launchdarkly/js-ai-sdk/issues/143)) ([dc74b48](https://github.com/launchdarkly/js-ai-sdk/commit/dc74b488b5c4f9918650c92e86d4cf45742504c5))
* **skills:** promote Agent Skills to core ([#159](https://github.com/launchdarkly/js-ai-sdk/issues/159)) ([c7135cd](https://github.com/launchdarkly/js-ai-sdk/commit/c7135cd90e1893dac959cca3bc762ff4862ffc25))


### Bug Fixes

* **AIC-3541:** accept a node-server-sdk client in initClient() without a cast ([#128](https://github.com/launchdarkly/js-ai-sdk/issues/128)) ([5819449](https://github.com/launchdarkly/js-ai-sdk/commit/58194493ebcea036115563ed2c2eda5aea303edd))
* **AIC-3570:** re-resolve graph flags on every invoke and stream ([#145](https://github.com/launchdarkly/js-ai-sdk/issues/145)) ([ce4f72e](https://github.com/launchdarkly/js-ai-sdk/commit/ce4f72e1512db304710e42f5358238f8bc0aa8f8))
* **AIC-3571:** visit every child before its parent in reverseTraverse ([#147](https://github.com/launchdarkly/js-ai-sdk/issues/147)) ([a17a2ce](https://github.com/launchdarkly/js-ai-sdk/commit/a17a2cebb973586bdfc0fa3fc8d79c9838d9a395))
* **AIC-3576:** record deferred judge scores under the evaluated config ([#148](https://github.com/launchdarkly/js-ai-sdk/issues/148)) ([d9fbee6](https://github.com/launchdarkly/js-ai-sdk/commit/d9fbee654da27c97cfeb69ef694b33e2bbac2d16))
* **AIC-3577:** send object tool results to the model as JSON ([#146](https://github.com/launchdarkly/js-ai-sdk/issues/146)) ([be41d87](https://github.com/launchdarkly/js-ai-sdk/commit/be41d876056fe84883207cd3f3ca74f42aaa42a0))
* **AIC-3596:** point the missing-OTel warning and docs at @launchdarkly/ai-otel ([#144](https://github.com/launchdarkly/js-ai-sdk/issues/144)) ([9b5f32e](https://github.com/launchdarkly/js-ai-sdk/commit/9b5f32e26c7e98025ab53082da0b810026695b31))
* **client:** show a judge an output of 0, false, {} or [] ([c971649](https://github.com/launchdarkly/js-ai-sdk/commit/c97164991ee5b070c0d2a2970fadf74d63b3d5fb))
* **client:** stop loading dotenv from library code ([#69](https://github.com/launchdarkly/js-ai-sdk/issues/69)) ([fea34f3](https://github.com/launchdarkly/js-ai-sdk/commit/fea34f309dba7f94264efaf0d065b9d80b29a8c2))
* forward the same model.parameters keys as the Python SDK ([#118](https://github.com/launchdarkly/js-ai-sdk/issues/118)) ([f7883ce](https://github.com/launchdarkly/js-ai-sdk/commit/f7883cec93b05824cf772a790eee2d93c2246a1e))
* give native graph spans their LaunchDarkly identity ([#101](https://github.com/launchdarkly/js-ai-sdk/issues/101)) ([4d97cfa](https://github.com/launchdarkly/js-ai-sdk/commit/4d97cfa4f81564f5389728dbd3e2d418e2f44f27))
* **judges:** a judge config's outputFormat must not reach the provider ([#56](https://github.com/launchdarkly/js-ai-sdk/issues/56)) ([8c6f4d2](https://github.com/launchdarkly/js-ai-sdk/commit/8c6f4d2c75a63bb39ec25e24a7c35abc5da2e4bc))
* **skills:** Correct the HTTP 403 advice now that server-side FDv2 is available to every account ([#141](https://github.com/launchdarkly/js-ai-sdk/issues/141)) ([5b7b732](https://github.com/launchdarkly/js-ai-sdk/commit/5b7b732c726dd701a84f7480848e71bfc1d50ff4))
* **skills:** default FDv2SkillStore endpoints from LD_BASE_URI and LD_STREAM_URI ([#134](https://github.com/launchdarkly/js-ai-sdk/issues/134)) ([05f77d9](https://github.com/launchdarkly/js-ai-sdk/commit/05f77d91b3e7e763d5f763677d93ca7d76f64774))

## [0.4.0](https://github.com/launchdarkly/js-ai-sdk/compare/@launchdarkly/ai-server-0.3.0...@launchdarkly/ai-server-0.4.0) (2026-10-09)


### Experimental

* **skills:** add experimental Agent Skills under `@launchdarkly/ai-server/experimental`, re-exported from `@launchdarkly/ai-node/experimental` ([a242659](https://github.com/launchdarkly/js-ai-sdk/commit/a242659783689f06d7ef2f1377c26a6735a7f81c))


### Features

* **AIC-3210:** support streaming responses from agent graph nodes ([#84](https://github.com/launchdarkly/js-ai-sdk/issues/84)) ([24671e8](https://github.com/launchdarkly/js-ai-sdk/commit/24671e84d802c233109a409a7f0fce9034490c7d))
* **AIC-3211:** record each graph node as its own tracking event ([#91](https://github.com/launchdarkly/js-ai-sdk/issues/91)) ([2df2923](https://github.com/launchdarkly/js-ai-sdk/commit/2df2923cd6f831a6583c9747b0d17626189d292c))
* **AIC-3416:** say the real reason when a bundler breaks an optional import [3/4] ([#78](https://github.com/launchdarkly/js-ai-sdk/issues/78)) ([7ee4d5a](https://github.com/launchdarkly/js-ai-sdk/commit/7ee4d5a8f6095c1123d4c718b7364b825d107446))
* **AIC-3495:** record which public helpers an application calls ([#115](https://github.com/launchdarkly/js-ai-sdk/issues/115)) ([aeb4019](https://github.com/launchdarkly/js-ai-sdk/commit/aeb40190b237bb75f788c4c925008c2a9a856ab4))
* **build:** build the AI SDK like the other LaunchDarkly JS SDKs so CommonJS apps can load it (2/4) ([#77](https://github.com/launchdarkly/js-ai-sdk/issues/77)) ([2cda755](https://github.com/launchdarkly/js-ai-sdk/commit/2cda7551c8feb7e352040384befea2cd76cb5d94))
* **client:** `initClient(client, options)` accepts telemetry options for a pre-initialized client ([a242659](https://github.com/launchdarkly/js-ai-sdk/commit/a242659783689f06d7ef2f1377c26a6735a7f81c))
* **client:** restore pickForwardedModelParameters for closed provider request types ([f7f85d0](https://github.com/launchdarkly/js-ai-sdk/commit/f7f85d0ae07aee14db7bc5df543003c50c602ba4))
* **client:** warn about unrecognized `initClient` options instead of ignoring them silently ([a242659](https://github.com/launchdarkly/js-ai-sdk/commit/a242659783689f06d7ef2f1377c26a6735a7f81c))


### Bug Fixes

* **client:** `shutdownTelemetry()` releases the OpenTelemetry globals the SDK registered, so a later `initClient` exports spans again ([a242659](https://github.com/launchdarkly/js-ai-sdk/commit/a242659783689f06d7ef2f1377c26a6735a7f81c))
* **client:** a repeat `initClient(client)` returns the client already set instead of replacing it ([a242659](https://github.com/launchdarkly/js-ai-sdk/commit/a242659783689f06d7ef2f1377c26a6735a7f81c))
* **client:** an `initClient` that fails, or that `shutdown()` interrupts, closes the client it built, and a failure is no longer cached, so the next call retries ([a242659](https://github.com/launchdarkly/js-ai-sdk/commit/a242659783689f06d7ef2f1377c26a6735a7f81c))
* **handlers:** camelize snake_case model.parameters for framework handlers ([75c6287](https://github.com/launchdarkly/js-ai-sdk/commit/75c6287ebdc4098df6722dfc76656b068e9a3985))
* **judges:** a judge's own config must not fail the run it grades ([#17](https://github.com/launchdarkly/js-ai-sdk/issues/17)) ([6e85cac](https://github.com/launchdarkly/js-ai-sdk/commit/6e85cac54bb877954071b2f80d61f4359710c3ae))
* pass AI Config model parameters through to every provider handler ([#73](https://github.com/launchdarkly/js-ai-sdk/issues/73)) ([993225f](https://github.com/launchdarkly/js-ai-sdk/commit/993225f3d1cb46016d5f2a21394d5dd505e27e4a))
* **vercel-messages:** map model.parameters onto AI SDK call settings ([d2a52ae](https://github.com/launchdarkly/js-ai-sdk/commit/d2a52ae1a89569f6fff7b1219b4c18bb458cb84c))
* **vercel:** tag vercelEvaluate spans with run identity ([#100](https://github.com/launchdarkly/js-ai-sdk/issues/100)) ([d32bede](https://github.com/launchdarkly/js-ai-sdk/commit/d32bedefc6d0693dad9b4e5a734f4c29f7859c12))

## [0.3.0](https://github.com/launchdarkly/js-ai-sdk/compare/@launchdarkly/ai-server-0.2.0...@launchdarkly/ai-server-0.3.0) (2026-09-18)


### Features

* **AIC-3106:** add multimodal history support to graph().invoke() ([#18](https://github.com/launchdarkly/js-ai-sdk/issues/18)) ([9737530](https://github.com/launchdarkly/js-ai-sdk/commit/9737530fbd0610fbaebf3f36e3f0c5b2e7c5c834))
* **client:** stamp modelKey and modelVersion from _ldMeta on tracking events ([758fe7c](https://github.com/launchdarkly/js-ai-sdk/commit/758fe7c0730f8f285a28ea702a6e4c8d87033312))
* **client:** stamp modelKey and modelVersion from _ldMeta on tracking events ([#66](https://github.com/launchdarkly/js-ai-sdk/issues/66)) ([89e4f0e](https://github.com/launchdarkly/js-ai-sdk/commit/89e4f0e45570ccfc4606deb3284dbaa343481bbe))


### Bug Fixes

* **client:** harden model stamps, share node trackData builder, keep judge results from inheriting parent model identity ([d374962](https://github.com/launchdarkly/js-ai-sdk/commit/d374962bf01024d5e2a6f1f2c3f11aaaea7ee75e))
* **client:** reject blank-string modelVersion and non-string modelKey in model stamps ([f80c016](https://github.com/launchdarkly/js-ai-sdk/commit/f80c0164224529f21192b5d2a62fc24381f65ade))
* extract LangChain content-block text and apply model parameters after eval ([#54](https://github.com/launchdarkly/js-ai-sdk/issues/54)) ([e34e779](https://github.com/launchdarkly/js-ai-sdk/commit/e34e779fd22181c7d455b696f44b1aa4523e76af))
* **graph:** prefer node tools before synthetic handoff routing ([#59](https://github.com/launchdarkly/js-ai-sdk/issues/59)) ([0578819](https://github.com/launchdarkly/js-ai-sdk/commit/0578819486cf0925e6e96ba7f4c74929a52edbdc))
* **telemetry:** a tool that returned nothing did not return null ([#21](https://github.com/launchdarkly/js-ai-sdk/issues/21)) ([92cfcee](https://github.com/launchdarkly/js-ai-sdk/commit/92cfcee615dd0fcfc9b29a89a5bd5858f0568535))

## [0.2.0](https://github.com/launchdarkly/js-ai-sdk/compare/@launchdarkly/ai-server-0.1.1...@launchdarkly/ai-server-0.2.0) (2026-09-08)


### Features

* **AIC-3230:** emit evaluation context identity ([#47](https://github.com/launchdarkly/js-ai-sdk/issues/47)) ([45f585f](https://github.com/launchdarkly/js-ai-sdk/commit/45f585fd25d7ee0dc6ad58c55424b3835f98f693))
* emit $ld:ai:sdk:info event per AI package ([#43](https://github.com/launchdarkly/js-ai-sdk/issues/43)) ([ba09c09](https://github.com/launchdarkly/js-ai-sdk/commit/ba09c09590a00042cf2435debafac6d2f87ee1b2))
* emit conversation id and judge evals ([d359c0b](https://github.com/launchdarkly/js-ai-sdk/commit/d359c0b6a6fdb3193e5596c5401a167f049890ff))
* emit evaluation context identity on feature_flag spans ([85fcae5](https://github.com/launchdarkly/js-ai-sdk/commit/85fcae5ace01b3c5de164600ccdffbadace10802))
* emit gen_ai.conversation.id ([#25](https://github.com/launchdarkly/js-ai-sdk/issues/25)) ([0c64af9](https://github.com/launchdarkly/js-ai-sdk/commit/0c64af9bbdc8978662ba57af30aaa939c4a841f2))
* gate the judge explanation on captureContent ([e820247](https://github.com/launchdarkly/js-ai-sdk/commit/e82024744ec8eff0f9f41f8aededb5d97f3ba8e2))
* record judge scores as gen_ai.evaluation.result ([8e9146f](https://github.com/launchdarkly/js-ai-sdk/commit/8e9146f84c56fd2835db44404da2ebf089bffadc))
* record judge scores as gen_ai.evaluation.result ([#27](https://github.com/launchdarkly/js-ai-sdk/issues/27)) ([a8d3bd5](https://github.com/launchdarkly/js-ai-sdk/commit/a8d3bd5b43da38696ea0c516ba26c8e760a4aab7))


### Bug Fixes

* **AIC-3230:** align user context canonical identity ([a06e964](https://github.com/launchdarkly/js-ai-sdk/commit/a06e9646244a42e372061c6975714190c6f6f780))
* bind conversation id at stream() call time ([bcf1e11](https://github.com/launchdarkly/js-ai-sdk/commit/bcf1e1147f5cb2bea4bc6f290d097e9a58070092))
* scope the processor, keep streaming parenting, accept a nullish id ([8edbb40](https://github.com/launchdarkly/js-ai-sdk/commit/8edbb40b30169fe61d2bf39a0c054430c68ccac4))
* stop exporting judge reasoning, restore error semantics, freeze the end time ([a8767cc](https://github.com/launchdarkly/js-ai-sdk/commit/a8767cc6b04aa29a8989796cdf036d90fe1d937c))
* use tool keys in tool call telemetry ([e55c010](https://github.com/launchdarkly/js-ai-sdk/commit/e55c010fba80eb0748a1be74e35b4fc3a8b99456))
* use tool keys in tool call telemetry ([#38](https://github.com/launchdarkly/js-ai-sdk/issues/38)) ([7b28715](https://github.com/launchdarkly/js-ai-sdk/commit/7b28715e41ad7cd4977df753fd1dd447be1e884a))
* warn when a conversation id is bound before OTel init ([2f0e367](https://github.com/launchdarkly/js-ai-sdk/commit/2f0e3670a4135b80dcccf05a9e9808d3d4a045d9))

## [0.1.1](https://github.com/launchdarkly/js-ai-sdk/compare/@launchdarkly/ai-server-0.1.0...@launchdarkly/ai-server-0.1.1) (2026-08-07)


### Bug Fixes

* add module docstring to client package ([4f1afb7](https://github.com/launchdarkly/js-ai-sdk/commit/4f1afb7d481f59904b5d60f67169c7c2af75d6a1))
* add module docstring to client package ([#12](https://github.com/launchdarkly/js-ai-sdk/issues/12)) ([1a361a9](https://github.com/launchdarkly/js-ai-sdk/commit/1a361a9e385091c89968521ad9d5185fd0b1ae58))

## [0.1.0](https://github.com/launchdarkly/js-ai-sdk/compare/@launchdarkly/ai-server-0.0.1...@launchdarkly/ai-server-0.1.0) (2026-08-05)


### Features

* initial commit — LaunchDarkly AI SDK for TypeScript ([977dba8](https://github.com/launchdarkly/js-ai-sdk/commit/977dba849cf8d9636030b664f99c0a86da74c0d2))
* initial commit — LaunchDarkly AI SDK for TypeScript ([#1](https://github.com/launchdarkly/js-ai-sdk/issues/1)) ([947f5bb](https://github.com/launchdarkly/js-ai-sdk/commit/947f5bb0c79d64f7e36985e4501bfdcee25c0a48))

## Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).
