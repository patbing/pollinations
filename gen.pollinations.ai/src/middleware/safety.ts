import { UpstreamError } from "@shared/error.ts";
import type {
    CreateChatCompletionRequest,
    MessageContentPart,
} from "@shared/schemas/openai.ts";
import type { SafetyFeature, SafeValue } from "@shared/schemas/safety.ts";
import {
    invalidSafeTokens,
    normalizeSafeValue,
    parseSafeFeatures,
    SAFETY_HEADER_NAME,
    VALID_SAFE_TOKENS,
} from "@shared/schemas/safety.ts";
import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import type { Env } from "@/env.ts";
import {
    applyGuardrail,
    type BedrockGuardrailEnv,
    type BedrockResponse,
    resolveBedrockGuardrailEnv,
} from "@/utils/bedrock-guardrail.ts";
import { classifyTriggers } from "@/utils/safety-features.ts";
import { getRequiredSafetyFeatures } from "./model.ts";

type SafetyContext = Context<Env>;
type ChatBody = CreateChatCompletionRequest & Record<string, unknown>;
type ChatMessage = ChatBody["messages"][number];
const SAFETY_HEADERS_KEY = "safetyHeaders";
const SAFETY_MAX_TEXT_CHARS = 50_000;
const SAFETY_MAX_TEXT_PARTS = 25;

export type SafetyVariables = {
    safetyHeaders?: Record<string, string>;
};

type SafetyInput = string | string[] | ChatBody;

type PreparedSafetyInput = {
    texts: string[];
    // Indexes of developer-written instructions (system prompts).
    instructions: ReadonlySet<number>;
    safe?: SafeValue;
    rebuild: (safeTexts: string[]) => SafetyInput;
};

type GuardrailInput = { originalIndex: number; text: string; offset: number };

export const INSTRUCTION_ROLES = new Set(["system", "developer"]);

export function applySafetyToInput(
    c: SafetyContext,
    input: string,
    safe?: SafeValue,
): Promise<string>;
export function applySafetyToInput(
    c: SafetyContext,
    input: string[],
    safe?: SafeValue,
    instructions?: ReadonlySet<number>,
): Promise<string[]>;
export function applySafetyToInput(
    c: SafetyContext,
    input: ChatBody,
): Promise<ChatBody>;
export async function applySafetyToInput(
    c: SafetyContext,
    input: SafetyInput,
    safe?: SafeValue,
    instructions: ReadonlySet<number> = new Set(),
): Promise<SafetyInput> {
    const prepared = prepareSafetyInput(input, safe, instructions);
    const safeTexts = await checkSafetyTexts(
        c,
        prepared.texts,
        prepared.instructions,
        prepared.safe,
    );
    return prepared.rebuild(safeTexts);
}

async function checkSafetyTexts(
    c: SafetyContext,
    texts: string[],
    instructions: ReadonlySet<number>,
    bodySafe?: SafeValue,
): Promise<string[]> {
    const safeValue = resolveSafeValue(c, bodySafe);
    const features = getRequestFeatures(safeValue);
    for (const feature of getRequiredSafetyFeatures(c.var.model)) {
        features.add(feature);
    }
    if (features.size === 0) return texts;

    const guardrailInputs = selectGuardrailInputs(texts);
    if (guardrailInputs.length === 0) return texts;

    setSafetyHeader(c, "X-Safety-Applied", [...features].join(","));

    const guardrailEnv = resolveBedrockGuardrailEnv(c.env);
    if (!guardrailEnv) {
        setSafetyHeader(c, "X-Safety-Status", "misconfigured");
        throw new HTTPException(503, {
            message: "Safety service not configured",
        });
    }

    const groups = await Promise.all(
        guardrailGroups(guardrailInputs, features, instructions).map(
            async (group) => ({
                ...group,
                response: await callGuardrail(c, group.inputs, guardrailEnv),
            }),
        ),
    );
    const intervened = groups.filter(
        (group) => group.response.action === "GUARDRAIL_INTERVENED",
    );

    const blockedFeatures = new Set<SafetyFeature>();
    const redactedIds = new Set<string>();
    for (const group of intervened) {
        const triggers = classifyTriggers(group.response, group.features);
        for (const feature of triggers.blockedFeatures) {
            blockedFeatures.add(feature);
        }
        for (const id of triggers.redactedIds) redactedIds.add(id);
    }
    if (blockedFeatures.size > 0) {
        throw new UpstreamError(400, {
            message: `Request blocked by safety filter: ${[...blockedFeatures].join(", ")}`,
            errorCode: "content_blocked",
        });
    }

    if (!features.has("privacy")) return texts;

    const safeTexts = [...texts];
    let changed = false;
    for (const { inputs, response } of intervened) {
        for (const [outputIndex, input] of inputs.entries()) {
            const redacted = response.outputs?.[outputIndex]?.text;
            if (!redacted || redacted === input.text) continue;
            safeTexts[input.originalIndex] =
                texts[input.originalIndex].slice(0, input.offset) + redacted;
            changed = true;
        }
    }

    if (changed) {
        if (redactedIds.size > 0) {
            setSafetyHeader(c, "X-Safety-Redacted", [...redactedIds].join(","));
        }
        return safeTexts;
    }

    return texts;
}

// Bedrock's prompt attack filter is meant for user input, and it flags
// ordinary system prompts such as "You are a helpful assistant." (#19633).
// Developer instructions are scanned without the shield feature.
function guardrailGroups(
    inputs: GuardrailInput[],
    features: Set<SafetyFeature>,
    instructions: ReadonlySet<number>,
) {
    if (!features.has("shield") || instructions.size === 0) {
        return [{ inputs, features }];
    }
    const isInstruction = (input: GuardrailInput) =>
        instructions.has(input.originalIndex);
    return [
        { inputs: inputs.filter((i) => !isInstruction(i)), features },
        {
            inputs: inputs.filter(isInstruction),
            features: new Set([...features].filter((f) => f !== "shield")),
        },
    ].filter((group) => group.inputs.length > 0 && group.features.size > 0);
}

async function callGuardrail(
    c: SafetyContext,
    inputs: GuardrailInput[],
    guardrailEnv: BedrockGuardrailEnv,
): Promise<BedrockResponse> {
    try {
        return await applyGuardrail(
            inputs.map((input) => input.text),
            "INPUT",
            guardrailEnv,
        );
    } catch (error) {
        c.get("log").error("Bedrock guardrail failed: {error}", {
            error: String(error),
        });
        setSafetyHeader(c, "X-Safety-Status", "unavailable");
        throw new HTTPException(503, {
            message: "Safety service temporarily unavailable",
        });
    }
}

function selectGuardrailInputs(texts: string[]) {
    const inputs: GuardrailInput[] = [];
    let remainingChars = SAFETY_MAX_TEXT_CHARS;
    let remainingParts = SAFETY_MAX_TEXT_PARTS;

    // Bound what goes to Bedrock. For large requests, scan the latest
    // text window and leave earlier context unchanged.
    for (
        let index = texts.length - 1;
        index >= 0 && remainingChars > 0 && remainingParts > 0;
        index--
    ) {
        const text = texts[index];
        if (!text.trim()) continue;

        const scannedText =
            text.length > remainingChars ? text.slice(-remainingChars) : text;
        inputs.push({
            originalIndex: index,
            text: scannedText,
            offset: text.length - scannedText.length,
        });
        remainingChars -= scannedText.length;
        remainingParts--;
    }

    return inputs.reverse();
}

function resolveSafeValue(
    c: SafetyContext,
    providedSafe?: SafeValue,
): SafeValue {
    if (providedSafe !== undefined && providedSafe !== null) {
        return providedSafe;
    }
    return c.req.query("safe") ?? c.req.header(SAFETY_HEADER_NAME);
}

export function withSafetyHeaders(
    c: SafetyContext,
    response: Response,
): Response {
    const safetyHeaders = c.get(SAFETY_HEADERS_KEY);
    if (!safetyHeaders) return response;

    const headers = new Headers(response.headers);
    for (const [name, value] of Object.entries(safetyHeaders)) {
        headers.set(name, value);
    }

    return new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers,
    });
}

function setSafetyHeader(c: SafetyContext, name: string, value: string): void {
    c.header(name, value);
    const current = c.get(SAFETY_HEADERS_KEY) ?? {};
    current[name] = value;
    c.set(SAFETY_HEADERS_KEY, current);
}

function prepareSafetyInput(
    input: SafetyInput,
    safe: SafeValue | undefined,
    instructions: ReadonlySet<number>,
): PreparedSafetyInput {
    if (typeof input === "string") {
        return {
            texts: [input],
            instructions,
            safe,
            rebuild: ([safeText]) => safeText,
        };
    }
    if (Array.isArray(input)) {
        return {
            texts: input,
            instructions,
            safe,
            rebuild: (safeTexts) => safeTexts,
        };
    }

    const targets = collectChatTextTargets(input);
    return {
        texts: targets.map((target) => target.text),
        instructions: new Set(
            targets.flatMap((target, index) =>
                target.kind === "system" ||
                INSTRUCTION_ROLES.has(input.messages[target.messageIndex].role)
                    ? [index]
                    : [],
            ),
        ),
        safe: input.safe as SafeValue,
        rebuild: (safeTexts) => rebuildChatInput(input, targets, safeTexts),
    };
}

function rebuildChatInput(
    body: ChatBody,
    targets: ChatTextTarget[],
    safeTexts: string[],
): ChatBody {
    let nextMessages = body.messages;
    let nextSystem = body.system;
    let changed = false;
    for (const [targetIndex, target] of targets.entries()) {
        const safeText = safeTexts[targetIndex];
        if (safeText === target.text) continue;
        changed = true;

        if (target.kind === "system") {
            nextSystem = safeText;
            continue;
        }

        if (nextMessages === body.messages) nextMessages = [...body.messages];
        const message = {
            ...nextMessages[target.messageIndex],
        } as ChatMessage;

        if (target.partIndex === undefined) {
            message.content = safeText;
        } else if (Array.isArray(message.content)) {
            const content = [...message.content] as MessageContentPart[];
            content[target.partIndex] = {
                ...content[target.partIndex],
                text: safeText,
            } as MessageContentPart;
            message.content = content;
        }

        nextMessages[target.messageIndex] = message;
    }

    if (!changed) return body;
    return {
        ...body,
        messages: nextMessages,
        ...(nextSystem !== undefined ? { system: nextSystem } : {}),
    };
}

type ChatTextTarget =
    | { kind: "system"; text: string }
    | {
          kind: "message";
          messageIndex: number;
          partIndex?: number;
          text: string;
      };

function collectChatTextTargets(body: ChatBody): ChatTextTarget[] {
    const targets: ChatTextTarget[] = [];
    if (typeof body.system === "string") {
        targets.push({ kind: "system", text: body.system });
    }

    for (const [messageIndex, message] of body.messages.entries()) {
        const content = message.content;
        if (typeof content === "string") {
            targets.push({ kind: "message", messageIndex, text: content });
            continue;
        }
        if (!Array.isArray(content)) continue;

        for (const [partIndex, part] of content.entries()) {
            if (isTextPart(part)) {
                targets.push({
                    kind: "message",
                    messageIndex,
                    partIndex,
                    text: part.text,
                });
            }
            // Non-text parts, like image_url/video_url, are not sent to
            // text-only Bedrock guardrails and remain unchanged.
        }
    }

    return targets;
}

function isTextPart(part: MessageContentPart): part is MessageContentPart & {
    type: "text";
    text: string;
} {
    return part.type === "text" && typeof part.text === "string";
}

function getRequestFeatures(safeValue: SafeValue) {
    const normalized = normalizeSafeValue(safeValue);
    const invalid = invalidSafeTokens(normalized);
    if (invalid.length > 0) {
        throw new HTTPException(400, {
            message: `Unknown safe feature: ${invalid.join(", ")}. Valid: ${[...VALID_SAFE_TOKENS].join(", ")}`,
        });
    }

    return parseSafeFeatures(normalized);
}
