/** The labelers whose labels Wisp sees, by DID, with the name its labels are shown under. */
const LABELERS: Record<string, string> = {
	"did:plc:ar7c4by46qjdydhdevvrndac": "bluesky",
	"did:plc:saslbwamakedc4h6c5bmshvz": "hailey",
	"did:plc:cdkysjo2taj2jpy3qoostthu": "bottags",
};

/** The `atproto-accept-labelers` header value that asks the AppView for every labeler in LABELERS. */
export const ACCEPT_LABELERS = Object.keys(LABELERS).join(", ");

export interface Label {
	src: string;
	val: string;
}

/** Labels as `labeler:value`, naming known labelers and the subject's own labels as `self`. */
export function labelNames(labels: readonly Label[] | undefined, subject: string): string[] {
	return (labels ?? []).map((label) => {
		const source = label.src === subject ? "self" : (LABELERS[label.src] ?? label.src);
		return `${source}:${label.val}`;
	});
}
