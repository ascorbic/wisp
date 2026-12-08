export interface StrongRef {
	uri: string;
	cid: string;
}

/** The refs for a reply to `parent`: the root of its thread when it is itself a reply, otherwise `parent`. */
export function replyRefs(parent: StrongRef & { value: unknown }): {
	root: StrongRef;
	parent: StrongRef;
} {
	const self = { uri: parent.uri, cid: parent.cid };
	const root = (parent.value as { reply?: { root?: Partial<StrongRef> } }).reply?.root;
	if (root?.uri && root.cid) return { root: { uri: root.uri, cid: root.cid }, parent: self };
	return { root: self, parent: self };
}
