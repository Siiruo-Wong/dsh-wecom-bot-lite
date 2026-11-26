window.__ModuleLoader__.load({
	id: "dsh-wecom-bot-lite",
	factory: (require) => {
		try {
			var module = { exports: {} };
		var exports = module.exports;
		const React = require("react");
		const h = React.createElement;
		const primitives = require("@deepseek-ai/dsh-client-ui-primitives");
		const {
			SettingsForm,
			SettingsFormModel,
			SettingsValueField,
			settingsTextField,
			settingsNumberField,
		} = primitives;

		/** 设置字典命名空间。 */
		const NS = "settings.wecomBotLite";
		/** Host 侧 profile 条目 id，同时是 configForms 的 namespace。 */
		const ENTRY_ID = "wecom-bot-lite";
		/** bundle 详情页配置位的 key（package 名）。 */
		const BUNDLE_NAME = "dsh-wecom-bot-lite";
		/** English copy. */
		const en = {
			title: "WeCom bot",
			description: "Drive a dsh agent from WeCom private chats or group @mentions, then push the answer back.",
			botId: "Bot ID",
			botIdHint: "WeCom admin console → Smart robot",
			botSecret: "Bot secret",
			botSecretHint: "Echoed in plain text on this local page. Edit to replace it; clear and save to remove it.",
			provider: "Model provider",
			providerHint: "Leave blank to follow the deployment default. Applies to the next message; the running conversation is rebuilt and keeps its history.",
			model: "Model",
			modelHint: "Leave blank to follow the selected provider's default. Applies to the next message.",
			modelNeedsProvider: "Select a provider first; a blank provider follows the deployment default.",
			workspace: "Workspace",
			workspaceHint: "Root for the agent's file and command tools. Leave blank to use the process working directory. Changing it starts a new session (#N) because cwd is fixed per session.",
			maxTokens: "Max output tokens",
			maxTokensHint: "0 means unlimited.",
			taskPrefix: "Persona / prefix",
			taskPrefixHint: "Prepended to every incoming message. Optional.",
			followDefault: "Follow deployment default",
			providerDefault: "Provider default model",
			catalogLoading: "Reading the available models…",
			catalogFailed: "Could not read the available models; type the ID instead.",
			overridden: "Overridden",
			reset: "Reset to default",
			invalidNumber: "Enter a number, or leave blank to use the default.",
			readOnly: "This deployment stores settings read-only.",
			unavailable: "This plugin is not loaded, so it cannot be configured right now.",
			save: "Save",
			saving: "Saving…",
			saveFailed: "The deployment did not accept these values; they were left for you to correct.",
		};

		/** Simplified Chinese copy. */
		const zh = {
			title: "企业微信机器人",
			description: "在企微里私聊机器人或群里 @ 它，驱动 dsh agent 干活，跑完把结果回推。",
			botId: "机器人 ID",
			botIdHint: "企微管理后台 → 智能机器人",
			botSecret: "机器人 Secret",
			botSecretHint: "明文回显（仅本机页面）。修改后保存即生效；清空并保存表示移除。",
			provider: "模型 Provider",
			providerHint: "留空跟随部署默认。保存后对下一条消息生效：正在跑的会话会重建（上下文保留）。",
			model: "模型 Model",
			modelHint: "留空使用所选 Provider 的默认模型。保存后对下一条消息生效。",
			modelNeedsProvider: "请先选择 Provider；Provider 留空时跟随部署默认。",
			workspace: "工作目录",
			workspaceHint: "agent 读写文件、执行命令的活动根；留空使用进程工作目录。cwd 按会话固化，改动会为每个对话新开一个会话号（#N）。",
			maxTokens: "单次输出上限",
			maxTokensHint: "0 表示不限制。",
			taskPrefix: "人设 / 前缀",
			taskPrefixHint: "拼在每条用户消息前，可留空。",
			followDefault: "跟随部署默认",
			providerDefault: "该 Provider 的默认模型",
			catalogLoading: "正在读取可用模型…",
			catalogFailed: "读取可用模型失败，可直接输入 ID。",
			overridden: "已覆盖",
			reset: "恢复默认",
			invalidNumber: "请填数字；留空表示使用默认值。",
			readOnly: "本部署的设置为只读。",
			unavailable: "该插件当前未加载，暂时无法配置。",
			save: "保存",
			saving: "保存中…",
			saveFailed: "本部署没有接受这些值，已保留供你修改。",
		};

		const fieldLabelStyle = {
			fontSize: 13,
			fontWeight: 500,
			lineHeight: 1.5,
			color: "var(--dsw-alias-label-primary, #222)",
		};
		const fieldHintStyle = {
			fontSize: 12,
			lineHeight: 1.5,
			color: "var(--dsw-alias-label-secondary, #666)",
		};
		const controlStyle = {
			font: "inherit",
			fontSize: 13,
			padding: "7px 10px",
			borderRadius: 8,
			border: "1px solid var(--dsw-alias-border-l2, #ddd)",
			background: "var(--dsw-alias-bg-layer-3, #fff)",
			color: "var(--dsw-alias-label-primary, #222)",
			boxSizing: "border-box",
			width: "100%",
		};
		const resetStyle = {
			font: "inherit",
			fontSize: 12,
			color: "var(--dsw-alias-label-secondary, #666)",
			background: "none",
			border: "none",
			cursor: "pointer",
			padding: 0,
		};

		/**
		 * 原生下拉字段；结构与 SettingsValueField 对齐（label / badge / control / hint）。
		 * @param {object} props - 字段属性
		 * @returns {object} React 元素
		 */
		function SelectField(props) {
			return h("div", { style: { display: "flex", flexDirection: "column", gap: 6, padding: "12px 0", borderTop: "1px solid var(--dsw-alias-border-l2, #eee)" } },
				h("div", { style: { display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 } },
					h("div", { style: fieldLabelStyle }, h("label", { htmlFor: props.id }, props.label)),
					props.overridden
						? h("span", { style: { display: "flex", alignItems: "center", gap: 8 } },
							h("span", { style: fieldHintStyle }, props.overriddenLabel),
							h("button", { type: "button", style: resetStyle, disabled: props.disabled, onClick: props.onReset }, props.resetLabel))
						: null),
				h("select", {
					id: props.id,
					style: controlStyle,
					value: props.value,
					disabled: props.disabled,
					onChange: (event) => props.onChange(event.target.value),
				}, props.options.map((option) => h("option", { key: option.value, value: option.value }, option.label))),
				props.hint ? h("p", { style: fieldHintStyle }, props.hint) : null,
			);
		}

		/**
		 * 设置页控制器：staged form + 共享设置镜像里的 secret 状态 + Host 模型目录。
		 */
		var WecomCardController = class {
			/**
			 * @param {object} ctx - 浏览器插件上下文
			 * @param {object} scope - configForms.get(ENTRY_ID) 返回的表单控制器
			 */
			constructor(ctx, scope) {
				this.ctx = ctx;
				this.scope = scope;
				this.catalog = { status: "idle", value: null, error: null };
				this.disposed = false;
				this.form = new SettingsFormModel(
					scope,
					[
						settingsTextField("botId"),
						settingsTextField("botSecret"),
						settingsTextField("provider"),
						settingsTextField("model"),
						settingsTextField("workspace"),
						settingsNumberField("maxTokens"),
						settingsTextField("taskPrefix"),
					],
				);
				this.store = this.form.bind(() => this.projection());
				// 模型目录是可选增强：会话/模型服务不在时 provider/model 退化成文本框，
				// 卡片仍能正常显示和保存。
				ctx.inject(["remote", "remote.session"], (remoteCtx) => {
					this.remoteCtx = remoteCtx;
					this.refreshCatalog();
					remoteCtx.remote.$on("llm/adapters-updated", () => this.refreshCatalog());
					remoteCtx.remote.$on("settings/document-updated", () => this.refreshCatalog());
					remoteCtx.remote.$on("credentials/record-updated", () => this.refreshCatalog());
					remoteCtx.remote.$on("credentials/reference-updated", () => this.refreshCatalog());
					remoteCtx.on("connection/reset", () => this.refreshCatalog());
				});
			}

			/** 重新读取 Host 的模型目录（与聊天里的模型选择器同源）。 */
			refreshCatalog() {
				if (this.disposed || this.remoteCtx === undefined) return;
				if (this.catalog.status !== "ready") {
					this.catalog = { status: "loading", value: this.catalog.value, error: null };
					this.publish();
				}
				this.loadCatalog();
			}

			async loadCatalog() {
				try {
					const response = await this.remoteCtx.remote.session.modelCatalog();
					if (this.disposed) return;
					if (!response.ok) {
						this.catalog = { status: "error", value: null, error: `${response.error.code}: ${response.error.message}` };
					} else {
						this.catalog = { status: "ready", value: response.value, error: null };
					}
				} catch (error) {
					if (this.disposed) return;
					this.catalog = { status: "error", value: null, error: error instanceof Error ? error.message : String(error) };
				}
				this.publish();
			}

			/** 页面快照：表单 shell + 字段 + secret + 模型目录 + 装配配置。 */
			projection() {
				return {
					...this.form.shell(),
					botId: this.form.field("botId"),
					botSecret: this.form.field("botSecret"),
					provider: this.form.field("provider"),
					model: this.form.field("model"),
					workspace: this.form.field("workspace"),
					maxTokens: this.form.field("maxTokens"),
					taskPrefix: this.form.field("taskPrefix"),
					catalog: this.catalog,
				};
			}

			/** 推送一次快照。 */
			publish() {
				if (this.disposed) return;
				this.store.set(this.projection());
			}

			/** 注入给 slot 的 hook 与表单动作。 */
			inject() {
				return {
					hooks: { wecomCard: this.store },
					...this.form.actions(),
				};
			}

			/** 释放表单与镜像订阅；可选模型服务的监听随子 fiber 一起释放。 */
			dispose() {
				this.disposed = true;
				this.form.dispose();
			}
		};

		/**
		 * 插件配置卡片。
		 * @param {object} props - slot 提供的 view/locale/hook/actions
		 * @returns {object} React 元素
		 */
		function WecomCard(props) {
			const t = props.t;
			const state = props.useWecomCard((snapshot) => snapshot);
			if (props.view === "summary") return t("description");

			const disabled = !state.writable;
			const catalog = state.catalog ?? { status: "idle", value: null, error: null };
			const groups = catalog.value?.groups ?? [];
			const fallback = catalog.status === "error"
				? t("catalogFailed")
				: catalog.status === "loading"
					? t("catalogLoading")
					: undefined;
			const currentProvider = state.provider.text;
			const currentModel = state.model.text;
			const group = groups.find((item) => item.id === currentProvider);
			const defaultSelection = catalog.value?.default;
			const defaultGroup = defaultSelection === undefined ? undefined : groups.find((item) => item.id === defaultSelection.provider);
			const defaultModel = defaultGroup?.models.find((item) => item.id === defaultSelection.model);
			const defaultText = defaultSelection === undefined
				? t("followDefault")
				: `${t("followDefault")}（${defaultGroup?.name ?? defaultSelection.provider} / ${defaultModel?.name ?? defaultSelection.model}）`;

			const providerOptions = [{ value: "", label: defaultText }];
			for (const item of groups) providerOptions.push({ value: item.id, label: item.name });

			const modelOptions = [];
			if (currentProvider === "") {
				modelOptions.push({ value: "", label: t("providerDefault") });
			} else {
				modelOptions.push({ value: "", label: t("providerDefault") });
				for (const model of group?.models ?? []) modelOptions.push({ value: model.id, label: model.name });
			}

			const valueField = (field, label, hint, extra) => h(SettingsValueField, {
				key: field,
				id: `plugin-config-wecom-bot-${field}`,
				label,
				hint,
				overriddenLabel: t("overridden"),
				resetLabel: t("reset"),
				invalidLabel: t("invalidNumber"),
				disabled,
				...state[field],
				onEdit: (text) => {
					props.edit(field, text);
				},
				onReset: () => {
					props.resetField(field);
				},
				...extra,
			});

			const useSelects = catalog.status === "ready" || groups.length > 0;
			const providerField = useSelects
				? h(SelectField, {
					key: "provider",
					id: "plugin-config-wecom-bot-provider",
					label: t("provider"),
					hint: fallback ?? t("providerHint"),
					overriddenLabel: t("overridden"),
					resetLabel: t("reset"),
					disabled,
					value: currentProvider,
					options: providerOptions,
					overridden: state.provider.overridden,
					onChange: (value) => {
						props.edit("provider", value);
						const nextGroup = groups.find((item) => item.id === value);
						if (value === "" || !(nextGroup?.models ?? []).some((model) => model.id === currentModel)) {
							props.edit("model", "");
						}
					},
					onReset: () => {
						props.resetField("provider");
						props.resetField("model");
					},
				})
				: valueField("provider", t("provider"), fallback ?? t("providerHint"), { placeholder: "deepseek-official" });

			const modelField = useSelects
				? h(SelectField, {
					key: "model",
					id: "plugin-config-wecom-bot-model",
					label: t("model"),
					hint: currentProvider === "" ? t("modelNeedsProvider") : fallback ?? t("modelHint"),
					overriddenLabel: t("overridden"),
					resetLabel: t("reset"),
					disabled: disabled || currentProvider === "",
					value: currentModel,
					options: modelOptions,
					overridden: state.model.overridden,
					onChange: (value) => {
						props.edit("model", value);
					},
					onReset: () => {
						props.resetField("model");
					},
				})
				: valueField("model", t("model"), fallback ?? t("modelHint"), { placeholder: "deepseek-flash" });

			return h(SettingsForm, {
				labels: {
					unavailable: t("unavailable"),
					readOnly: t("readOnly"),
					saveFailed: t("saveFailed"),
					save: t("save"),
					saving: t("saving"),
				},
				state,
				onSave: props.save,
				onDiscard: props.discard,
			}, [
				valueField("botId", t("botId"), t("botIdHint")),
				valueField("botSecret", t("botSecret"), t("botSecretHint")),
				providerField,
				modelField,
				valueField("workspace", t("workspace"), t("workspaceHint"), { placeholder: "/path/to/workdir" }),
				valueField("maxTokens", t("maxTokens"), t("maxTokensHint"), { numeric: true }),
				valueField("taskPrefix", t("taskPrefix"), t("taskPrefixHint")),
			]);
		}

		/**
		 * 服务就位后挂载卡片：注册字典、创建表单、仅在 Host 提供该 namespace 时
		 * 注册到 bundle 详情页的 `plugins.bundle.config`。
		 * @param {object} ctx - 已注入 slots/configForms/locale 的上下文
		 */
		function mount(ctx) {
			const t = ctx.locale.bind(NS);
			ctx.effect(() => ctx.locale.register(NS, { zh, en }), "dsh-wecom-bot-lite: dictionaries");
			const controller = new WecomCardController(ctx, ctx.configForms.get(ENTRY_ID));
			ctx.effect(() => () => controller.dispose(), "dsh-wecom-bot-lite: form subscription");
			// 第三方 bundle 的规范配置位：注册到 package 自己的详情页
			// (Plugins → Installed plugins → 企业微信机器人)，而不是官方内置分组 plugins.item。
			ctx.effect(() => ctx.configForms.whileServed([ENTRY_ID], () => ctx.slots.inject("plugins.bundle.config", () => ctx.slots.register({
				name: "plugins.bundle.config",
				key: BUNDLE_NAME,
				locale: NS,
				inject: () => controller.inject(),
			}, WecomCard))), "dsh-wecom-bot-lite: bundle page");
		}

		/** 浏览器控制台日志；任何失败都不能冒泡成 boot 失败。 */
		function warn(ctx, error) {
			try {
				(ctx.logger ?? console).warn("[dsh-wecom-bot-lite] client disabled:", error);
			} catch {
				/* ignore */
			}
		}

		// 关键：条目本身不声明任何必需服务。缺少 slots/configForms/locale 时,
		// 子 fiber 继续等待,但本 entry 已经是 ACTIVE,不会触发 web boot 的
		// "1 entry did not activate" 致命错误。
		exports.inject = [];
		/**
		 * 浏览器端入口。任何异常都吞掉并记录,保证插件故障不影响应用启动。
		 * @param {object} ctx - 浏览器插件上下文
		 */
		exports.apply = function apply(ctx) {
			try {
				ctx.inject(["slots", "configForms", "locale"], (services) => {
					try {
						mount(services);
					} catch (error) {
						warn(services, error);
					}
				});
			} catch (error) {
				warn(ctx, error);
			}
		};

			return module.exports;
		} catch (error) {
			// Last-resort guard: a failing client bundle must never make the entry
			// inactive, because DSH 0.2.x web boot treats any inactive entry as fatal.
			try {
				console.warn("[dsh-wecom-bot-lite] client bundle disabled:", error);
			} catch {
				/* ignore */
			}
			return { inject: [], apply: () => {} };
		}
	},
});
