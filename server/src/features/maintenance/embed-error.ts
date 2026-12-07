/** A value the archive reader refuses; Django raises ValueError (or TypeError, KeyError) for these. */
export class EmbedError extends Error {
	override name = "EmbedError";
}
