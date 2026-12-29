// dsh-openai-tts client half — the "OpenAI TTS" settings page.
//
// Host routes: GET/POST /openai-tts/settings, POST /openai-tts/test,
// POST /openai-tts/scan. The model and voice are dropdowns filled from the
// endpoint's own /models and /voices lists; saving or opening the page scans
// automatically, so nothing has to be typed by hand.
//
// Auto-play: when enabled, a new finalized assistant reply is read aloud
// through the official read-aloud button (found by its data-read-aloud
// attribute on the assistant action row), exactly as if it were clicked.
window.__ModuleLoader__.load({
	id: "dsh-openai-tts",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		var react = require("react");
		var h = react.createElement;

		const name = "openai-tts-client";
		const inject = ["slots"];
		const ROUTE = "/openai-tts";
		const CSS = `
.ot-card{border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-3);border-radius:12px;padding:16px}
.ot-row{display:flex;flex-direction:column;gap:4px;margin-bottom:12px}
.ot-label{font-size:12px;color:var(--dsw-alias-label-secondary)}
.ot-input{border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-3);height:32px;font:inherit;color:var(--dsw-alias-label-primary);border-radius:8px;padding:0 10px;font-size:13px;box-sizing:border-box;width:100%}
.ot-input:focus-visible{outline:none;border-color:var(--dsw-alias-brand-primary)}
.ot-select{appearance:none;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-3);height:32px;font:inherit;color:var(--dsw-alias-label-primary);border-radius:8px;padding:0 28px 0 10px;font-size:13px;box-sizing:border-box;width:100%;cursor:pointer;background-image:linear-gradient(45deg,transparent 50%,var(--dsw-alias-label-tertiary) 50%),linear-gradient(135deg,var(--dsw-alias-label-tertiary) 50%,transparent 50%);background-position:calc(100% - 15px) 14px,calc(100% - 10px) 14px;background-size:5px 5px,5px 5px;background-repeat:no-repeat}
.ot-select:focus-visible{outline:none;border-color:var(--dsw-alias-brand-primary)}
.ot-row2{display:flex;gap:12px;flex-wrap:wrap}
.ot-row2 .ot-row{flex:1;min-width:140px}
.ot-btns{display:flex;gap:8px;align-items:center;margin-top:6px;flex-wrap:wrap}
.ot-btn{appearance:none;font:inherit;cursor:pointer;border:1px solid transparent;border-radius:8px;padding:5px 16px;font-size:13px;line-height:1.5}
.ot-btn:disabled{opacity:.45;cursor:default}
.ot-btn-main{background:var(--dsw-alias-label-primary);color:var(--dsw-alias-bg-layer-3)}
.ot-btn-ghost{background:transparent;border-color:var(--dsw-alias-border-l2);color:var(--dsw-alias-label-secondary)}
.ot-check{display:flex;align-items:center;gap:8px;font-size:13px;color:var(--dsw-alias-label-primary);margin:4px 0 12px}
.ot-check input{width:16px;height:16px;accent-color:var(--dsw-alias-brand-primary);cursor:pointer}
.ot-msg{font-size:12px;line-height:1.6;margin-top:10px;word-break:break-word}
.ot-ok{color:var(--dsw-alias-state-success-primary)}
.ot-err{color:var(--dsw-alias-label-error)}
.ot-mut{color:var(--dsw-alias-label-tertiary)}
.ot-hint{font-size:12px;color:var(--dsw-alias-label-tertiary);margin-top:10px;line-height:1.6}
`;

		async function api(method, path, body) {
			const res = await fetch(ROUTE + path, {
				method,
				credentials: "same-origin",
				headers: body !== undefined ? { "content-type": "application/json" } : undefined,
				body: body !== undefined ? JSON.stringify(body) : undefined,
			});
			const data = await res.json().catch(() => ({}));
			return { status: res.status, ok: res.ok && data && data.ok === true, data: data || {} };
		}

		function decodeBase64(str) {
			const bin = atob(str);
			const bytes = new Uint8Array(bin.length);
			for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
			return bytes;
		}

		function playPcm(base64, sampleRate) {
			const bytes = decodeBase64(base64);
			const AudioCtor = window.AudioContext || window.webkitAudioContext;
			if (!AudioCtor) return { stop() {}, context: null };
			const context = new AudioCtor();
			const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
			const samples = bytes.byteLength >> 1;
			const buffer = context.createBuffer(1, samples, sampleRate || 24000);
			const channel = buffer.getChannelData(0);
			for (let i = 0; i < samples; i++) channel[i] = view.getInt16(i * 2, true) / 32768;
			const source = context.createBufferSource();
			source.buffer = buffer;
			source.connect(context.destination);
			source.onended = () => { try { context.close(); } catch (e) {} };
			source.start();
			return { stop() { try { source.stop(); context.close(); } catch (e) {} }, context };
		}

		// ── streaming auto-speak ────────────────────────────────────────────
		//
		// Replies stream in, so waiting for the finished message to press the
		// read-aloud button makes audio start late. This watches the live partial
		// assistant text (`useChat(s => s.legacy.partial)` — text blocks only),
		// cuts it at sentence ends as it arrives, sends each finished sentence to
		// POST /openai-tts/speak, and plays the PCM chunks back to back. One
		// request at a time, in order; a new turn drops the previous queue.
		const AUTOPLAY_KEY = "dsh-openai-tts:autoPlay";
		const SPEEDS = ["0.5", "0.75", "1", "1.25", "1.5", "2"];
		const PARALLEL_CHOICES = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
		const STRONG_MARKS = "。！？；!?;\n";
		const SPEAK_MIN_CHARS = 2;

		let autoPlayEnabled = true; // host settings correct this on startup

		function speakTextBlocks(blocks) {
			if (!Array.isArray(blocks)) return "";
			let out = "";
			for (let i = 0; i < blocks.length; i++) {
				const b = blocks[i];
				if (b && b.kind === "text" && typeof b.text === "string") out += b.text;
			}
			return out;
		}

		function plainSpeakText(md) {
			let t = String(md);
			t = t.replace(/```[\s\S]*?(```|$)/g, " ");
			t = t.replace(/`([^`]*)`/g, "$1");
			t = t.replace(/!\[([^\]]*)\]\([^)]*\)/g, "");
			t = t.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1");
			t = t.replace(/\*\*([^*]+)\*\*/g, "$1").replace(/__([^_]+)__/g, "$1").replace(/~~([^~]+)~~/g, "$1");
			t = t.replace(/^#{1,6}\s*/gm, "").replace(/^\s*[-*+]\s+/gm, "").replace(/^\s*\d+\.\s+/gm, "");
			return t.replace(/\s+/g, " ").trim();
		}

		function boundaryAfter(text, from) {
			for (let i = text.length - 1; i >= from; i--) {
				if (STRONG_MARKS.indexOf(text[i]) >= 0) return i + 1;
			}
			return -1;
		}

		// Parallel synthesis queue: every finished sentence is sent right away,
		// up to SPEAK_CONCURRENCY requests in flight at once. Responses carry a
		// sequence number and are chained in sentence order, so the audio always
		// plays in the order the model wrote the text even when a later sentence
		// comes back faster than an earlier one.
		// Concurrency for the streaming auto-speak: the user picks 1..10 requests
		// in flight; the host settings carry it as the number `parallel`.
		let speakParallel = 3; // host settings correct this on startup
		function speakConcurrency() { return Math.min(10, Math.max(1, Math.round(Number(speakParallel) || 1))); }
		const speakState = { ctx: null, endTime: 0, sources: [], generation: 0, nextSeq: 1, seqCounter: 1, inflight: 0, pending: new Map(), queue: [], flushTimer: null };

		function stopSpeakAudio() {
			speakState.generation++;
			speakState.inflight = 0;
			speakState.nextSeq = 1;
			speakState.seqCounter = 1;
			speakState.pending.clear();
			speakState.queue = [];
			if (speakState.flushTimer !== null) { clearTimeout(speakState.flushTimer); speakState.flushTimer = null; }
			for (const s of speakState.sources) { try { s.stop(); } catch (e) {} }
			speakState.sources = [];
			if (speakState.ctx !== null) { try { speakState.ctx.close(); } catch (e) {} speakState.ctx = null; }
			speakState.endTime = 0;
		}

		function enqueuePcm(base64, sampleRate) {
			const bytes = decodeBase64(base64);
			if (bytes.length < 2) return;
			const AudioCtor = window.AudioContext || window.webkitAudioContext;
			if (!AudioCtor) return;
			if (speakState.ctx === null) speakState.ctx = new AudioCtor();
			const ctx = speakState.ctx;
			// A browser creates an AudioContext without a user gesture in the
			// `suspended` state, which is silent: ask it to resume, and the
			// first pointer/key event installed below unlocks it for good.
			if (ctx.state === "suspended" && typeof ctx.resume === "function") {
				try { ctx.resume(); } catch (e) {}
			}
			const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
			const samples = bytes.byteLength >> 1;
			const buffer = ctx.createBuffer(1, samples, sampleRate || 24000);
			const channel = buffer.getChannelData(0);
			for (let i = 0; i < samples; i++) channel[i] = view.getInt16(i * 2, true) / 32768;
			const source = ctx.createBufferSource();
			source.buffer = buffer;
			source.connect(ctx.destination);
			const start = Math.max(speakState.endTime, ctx.currentTime + 0.03);
			source.start(start);
			speakState.endTime = start + buffer.duration;
			speakState.sources.push(source);
			source.addEventListener("ended", () => {
				const i = speakState.sources.indexOf(source);
				if (i >= 0) speakState.sources.splice(i, 1);
			}, { once: true });
		}

		/** Play finished audio in sentence order as soon as the head of the queue is ready. */
		function flushOrdered(generation) {
			if (generation !== speakState.generation) return;
			speakState.flushTimer = null;
			let progressed = true;
			while (progressed) {
				progressed = false;
				for (let seq = speakState.nextSeq; ; seq++) {
					const item = speakState.pending.get(seq);
					if (item === undefined) break;
					if (item.pcm === undefined) break; // earlier sentence still in flight
					speakState.pending.delete(seq);
					speakState.nextSeq = seq + 1;
					if (item.pcm !== null) enqueuePcm(item.pcm, item.sampleRate);
					progressed = true;
				}
			}
		}

		/** One in-flight request; plays when its turn in the order arrives. */
		async function runSpeakRequest(text, seq, generation) {
			try {
				const res = await fetch(ROUTE + "/speak", {
					method: "POST",
					credentials: "same-origin",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ text }),
				});
				const data = await res.json().catch(() => ({}));
				if (generation !== speakState.generation) return;
				const item = speakState.pending.get(seq);
				if (item === undefined) return;
				if (data && data.ok === true && typeof data.pcm === "string") {
					item.pcm = data.pcm;
					item.sampleRate = data.sampleRate || 24000;
				} else {
					console.error("[openai-tts] speak failed:", data && data.error ? data.error : res.status);
					item.pcm = null;
				}
			} catch (e) {
				if (generation === speakState.generation) {
					const item = speakState.pending.get(seq);
					if (item !== undefined) item.pcm = null;
				}
				console.error("[openai-tts] speak request failed:", e);
			} finally {
				if (generation === speakState.generation) {
					speakState.inflight--;
					flushOrdered(generation);
					pumpSpeakQueue(generation);
				}
			}
		}

		/** Start queued sentences while the in-flight count is below the limit. */
		function pumpSpeakQueue(generation) {
			if (generation !== speakState.generation) return;
			const limit = speakConcurrency();
			while (speakState.inflight < limit && speakState.queue.length > 0) {
				const job = speakState.queue.shift();
				speakState.inflight++;
				void runSpeakRequest(job.text, job.seq, generation);
			}
		}

		function speakSentence(text, generation) {
			if (generation !== speakState.generation || !autoPlayEnabled) return;
			if (typeof text !== "string" || text.trim().length === 0) return;
			if (speakState.queue === undefined) speakState.queue = [];
			const seq = speakState.seqCounter++;
			// Register the slot now so the order is fixed at enqueue time, not
			// at completion time.
			speakState.pending.set(seq, { pcm: undefined, sampleRate: 24000 });
			speakState.queue.push({ text, seq });
			pumpSpeakQueue(generation);
		}

		/**
		 * Invisible session-scoped host: watches the streaming partial reply and
		 * speaks each sentence as it completes. Registered in
		 * `conversation.input.overlay` (session-scoped, gets useChat + sessionId).
		 */
		function AutoSpeakHost({ useChat, sessionId }) {
			const partial = useChat((s) => s && s.legacy ? s.legacy.partial : null);
			const ref = react.useRef({ session: null, turn: null, step: null, raw: "", offset: 0 });
			react.useEffect(() => {
				const st = ref.current;
				if (!partial) {
					if (st.raw && st.offset < st.raw.length) {
						const rest = plainSpeakText(st.raw.slice(st.offset));
						if (rest.length >= SPEAK_MIN_CHARS) speakSentence(rest, speakState.generation);
					}
					st.step = null;
					st.raw = "";
					st.offset = 0;
					return;
				}
				// A new turn (or session) drops whatever is still queued from the last one.
				if (st.session !== sessionId || st.turn !== partial.turn) {
					if (st.session !== null) stopSpeakAudio();
					st.session = sessionId;
					st.turn = partial.turn;
					st.step = null;
					st.raw = "";
					st.offset = 0;
				}
				if (st.step !== partial.step) {
					st.step = partial.step;
					st.raw = "";
					st.offset = 0;
				}
				const raw = speakTextBlocks(partial.blocks);
				if (raw === st.raw) return;
				st.raw = raw;
				let cut = boundaryAfter(raw, st.offset);
				while (cut > st.offset) {
					const piece = plainSpeakText(raw.slice(st.offset, cut));
					if (piece.length >= SPEAK_MIN_CHARS) speakSentence(piece, speakState.generation);
					st.offset = cut;
					cut = boundaryAfter(raw, st.offset);
				}
			}, [partial, sessionId]);
			return null;
		}

		function TtsCard() {
			const [form, setForm] = react.useState({ baseUrl: "", apiKey: "", model: "", voice: "", speed: "1" });
			const [voices, setVoices] = react.useState([]);
			const [models, setModels] = react.useState([]);
			const [autoPlay, setAutoPlay] = react.useState(false);
			const [parallel, setParallel] = react.useState("3");
			const [apiKeySet, setApiKeySet] = react.useState(false);
			const [ready, setReady] = react.useState(false);
			const [loading, setLoading] = react.useState(true);
			const [busy, setBusy] = react.useState("");
			const [msg, setMsg] = react.useState(null);
			const [lastEndpoint, setLastEndpoint] = react.useState("");
			const playerRef = react.useRef(null);

			const applySettings = (s) => {
				if (!s) return;
				setForm((prev) => ({
					baseUrl: s.baseUrl !== undefined ? s.baseUrl : prev.baseUrl,
					apiKey: s.apiKeySet === true && s.apiKey !== undefined ? s.apiKey : "",
					model: s.model !== undefined ? s.model : prev.model,
					voice: s.voice !== undefined ? s.voice : prev.voice,
					speed: s.speed !== undefined ? String(s.speed) : prev.speed,
				}));
				if (Array.isArray(s.models) && s.models.length > 0) setModels(s.models);
				if (Array.isArray(s.voices) && s.voices.length > 0) setVoices(s.voices);
				setAutoPlay(s.autoPlay === true);
				const pv = typeof s.parallel === "number" ? s.parallel : (s.parallel === false ? 1 : 3);
				setParallel(String(pv));
				speakParallel = pv;
				setApiKeySet(s.apiKeySet === true);
				setReady(s.ready === true);
				if (typeof s.endpoint === "string") setLastEndpoint(s.endpoint);
				// Keep the DOM autoplay watcher in step with the saved setting.
				autoPlayEnabled = s.autoPlay === true;
				if (!autoPlayEnabled) stopSpeakAudio();
				try { window.localStorage.setItem(AUTOPLAY_KEY, autoPlayEnabled ? "1" : "0"); } catch (e) {}
			};

			react.useEffect(() => {
				let cancelled = false;
				(async () => {
					const res = await api("GET", "/settings");
					if (cancelled) return;
					setLoading(false);
					if (res.ok) {
						applySettings(res.data.settings);
					} else if (res.status === 401) {
						setMsg({ ok: false, text: "未登录：请先在浏览器里登录 DSH" });
					} else {
						setMsg({ ok: false, text: `读取设置失败（HTTP ${res.status}）` });
					}
				})();
				return () => { cancelled = true; if (playerRef.current) { playerRef.current.stop(); playerRef.current = null; } };
			}, []);

			const update = (key) => (ev) => {
				const value = ev && ev.target ? ev.target.value : ev;
				setForm((prev) => ({ ...prev, [key]: value }));
			};

			const save = async () => {
				setBusy("save");
				setMsg(null);
				try {
					const res = await api("POST", "/settings", {
						baseUrl: form.baseUrl,
						apiKey: form.apiKey,
						model: form.model,
						voice: form.voice,
						speed: Number(form.speed),
						autoPlay,
						parallel: Number(parallel),
					});
					if (res.ok) {
						applySettings(res.data.settings);
						const s = res.data.settings || {};
						const counts = [];
						if (Array.isArray(s.models) && s.models.length > 0) counts.push(`${s.models.length} 个模型`);
						if (Array.isArray(s.voices) && s.voices.length > 0) counts.push(`${s.voices.length} 个音色`);
						setMsg({ ok: true, text: `已保存并自动扫描到 ${counts.join("、") || "配置"}${s.ready ? "，接口已就绪。" : "。"}` });
					} else {
						setMsg({ ok: false, text: res.data.error || `保存失败（HTTP ${res.status}）` });
					}
				} catch (e) {
					setMsg({ ok: false, text: `保存失败：${e && e.message ? e.message : e}` });
				} finally {
					setBusy("");
				}
			};

			const test = async () => {
				if (playerRef.current) { playerRef.current.stop(); playerRef.current = null; }
				setBusy("test");
				setMsg(null);
				try {
					const res = await api("POST", "/test", {
						baseUrl: form.baseUrl,
						apiKey: form.apiKey,
						model: form.model,
						voice: form.voice,
						speed: Number(form.speed),
					});
					if (res.ok && typeof res.data.pcm === "string") {
						try {
							playerRef.current = playPcm(res.data.pcm, res.data.sampleRate);
							setMsg({ ok: true, text: `测试成功：${res.data.bytes} 字节，采样率 ${res.data.sampleRate} Hz，正在播放…` });
						} catch (e) {
							setMsg({ ok: false, text: `音频已返回但播放失败：${e && e.message ? e.message : e}` });
						}
					} else {
						setMsg({ ok: false, text: res.data.error || `测试失败（HTTP ${res.status}）` });
					}
				} catch (e) {
					setMsg({ ok: false, text: `测试失败：${e && e.message ? e.message : e}` });
				} finally {
					setBusy("");
				}
			};

			const textField = (key, label, placeholder, type) => h("div", { className: "ot-row" },
				h("label", { className: "ot-label" }, label),
				h("input", {
					className: "ot-input",
					type: type || "text",
					value: form[key],
					placeholder: placeholder || "",
					disabled: busy !== "" || loading,
					onChange: update(key),
					autoComplete: "off",
					spellCheck: false,
				}));

			const selectField = (key, label, options, emptyText) => h("div", { className: "ot-row" },
				h("label", { className: "ot-label" }, label),
				options.length === 0
					? h("div", { className: "ot-input ot-mut", style: { display: "flex", alignItems: "center" } }, emptyText)
					: h("select", {
						className: "ot-select",
						value: form[key],
						disabled: busy !== "" || loading,
						onChange: update(key),
					}, options.map((value) => h("option", { key: value, value }, value))));

			return h("div", null,
				h("style", { "data-plugin-css": "dsh-openai-tts/card", dangerouslySetInnerHTML: { __html: CSS } }),
				h("div", { className: "ot-card" },
					h("div", { className: "ot-mut", style: { fontSize: 13, marginBottom: 12 } },
						"用 OpenAI 兼容的 /v1/audio/speech 接口做语音合成。接口就绪后，回复上的听筒（朗读）按钮会自动出现。"),
					loading
						? h("div", { className: "ot-mut" }, "加载中…")
						: h("div", null,
							textField("baseUrl", "接口地址 (baseUrl)", "http://example.com/v1 或 https://api.openai.com/v1", "text"),
							textField("apiKey", apiKeySet ? "API Key（已保存，留空或保持掩码表示不改）" : "API Key", "sk-…", "password"),
							h("div", { className: "ot-row2" },
								selectField("model", "模型 (model)", models, "保存后自动扫描模型"),
								selectField("voice", "音色 (voice)", voices, "保存后自动扫描音色"),
								selectField("speed", "语速 (speed)", SPEEDS, "")),
							h("div", { className: "ot-row" },
								h("label", { className: "ot-label" }, "并行合成（同时请求句数，1–10）"),
								h("select", {
									className: "ot-select",
									value: parallel,
									disabled: busy !== "" || loading,
									onChange: (ev) => { setParallel(ev.target.value); speakParallel = Number(ev.target.value); },
								}, PARALLEL_CHOICES.map((n) => h("option", { key: n, value: String(n) }, n === 1 ? "1（串行）" : String(n))))),
							h("label", { className: "ot-check" },
								h("input", {
									type: "checkbox",
									checked: autoPlay,
									disabled: busy !== "" || loading,
									onChange: (ev) => setAutoPlay(ev.target.checked),
								}),
								"新回复自动朗读"),
							h("div", { className: "ot-btns" },
								h("button", {
									type: "button", className: "ot-btn ot-btn-main",
									disabled: busy !== "",
									onClick: save,
								}, busy === "save" ? "保存中…" : "保存"),
								h("button", {
									type: "button", className: "ot-btn ot-btn-ghost",
									disabled: busy !== "",
									onClick: test,
								}, busy === "test" ? "测试中…" : "测试"),
								h("span", { className: "ot-mut", style: { marginLeft: "auto", fontSize: 12 } },
									ready ? "TTS 就绪" : "未就绪")),
							msg ? h("p", { className: "ot-msg " + (msg.ok ? "ot-ok" : "ot-err") }, msg.text) : null,
							lastEndpoint ? h("p", { className: "ot-msg ot-mut" }, `实际请求端点：${lastEndpoint}`) : null,
							h("p", { className: "ot-hint" },
								"保存后会自动向接口的 /models 和 /voices 扫描模型与音色，下拉框里就是可用值。测试会合成一句“你好，这是 OpenAI TTS 的试听。”并立即播放。勾选「新回复自动朗读」后，每条新回复会用你选的音色自动朗读。"))));
		}

		function apply(ctx) {
			// The host settings are authoritative for the autoplay switch; the
			// localStorage copy keeps it right before the first answer arrives.
			try {
				const cached = window.localStorage.getItem(AUTOPLAY_KEY);
				if (cached !== null) autoPlayEnabled = cached === "1";
			} catch (e) {}
			fetch(ROUTE + "/settings", { credentials: "same-origin" })
				.then((res) => res.json())
				.then((data) => {
					if (data && data.ok && data.settings) {
						autoPlayEnabled = data.settings.autoPlay === true;
						speakParallel = typeof data.settings.parallel === "number" ? data.settings.parallel : 3;
						try { window.localStorage.setItem(AUTOPLAY_KEY, autoPlayEnabled ? "1" : "0"); } catch (e) {}
					}
				})
				.catch(() => {});
			// Browser autoplay policy: an AudioContext created outside a user gesture
			// starts suspended. The first pointer/key event resumes it (and any
			// context made later), so streaming speech becomes audible.
			ctx.effect(() => {
				if (typeof document === "undefined") return () => {};
				const unlock = () => {
					if (speakState.ctx !== null && speakState.ctx.state === "suspended") {
						try { speakState.ctx.resume(); } catch (e) {}
					}
				};
				document.addEventListener("pointerdown", unlock, true);
				document.addEventListener("keydown", unlock, true);
				return () => {
					document.removeEventListener("pointerdown", unlock, true);
					document.removeEventListener("keydown", unlock, true);
				};
			}, "openai-tts: audio unlock");
			ctx.inject(["slots"], (scope) => {
				if (!scope || !scope.slots || typeof scope.slots.inject !== "function") return;
				scope.slots.inject("settings.section", () => scope.slots.register(
					{ name: "settings.section", id: "openai-tts", order: 60, label: () => "OpenAI TTS" },
					() => h(TtsCard)
				));
				// Streaming auto-speak: sees the live partial reply and speaks each
				// finished sentence while the reply is still being written.
				scope.slots.inject("conversation.input.overlay", () => scope.slots.register(
					{ name: "conversation.input.overlay", id: "openai-tts-autospeak", order: 90 },
					(props) => (typeof props.useChat === "function"
						? h(AutoSpeakHost, { useChat: props.useChat, sessionId: props.sessionId })
						: null)
				));
			});
		}

		exports.name = name;
		exports.inject = inject;
		exports.apply = apply;
		exports.__test = { TtsCard, playPcm, decodeBase64 };
		return module.exports;
	}
});
