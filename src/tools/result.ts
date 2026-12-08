import type { ToolExecutionResult } from "@earendil-works/pi-durable";

/** A tool result for the model: the value as JSON text. */
export function json(value: unknown): ToolExecutionResult {
	return { output: [{ type: "text", text: JSON.stringify(value) ?? "null" }] };
}

/** An error result the model sees and can act on. */
export function toolError(message: string): ToolExecutionResult {
	return { output: [{ type: "text", text: message }], isError: true };
}
