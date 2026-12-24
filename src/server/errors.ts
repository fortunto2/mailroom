/** An error the API returns as it is, in Resend's shape: { statusCode, name, message }. */
export class ApiError extends Error {
	constructor(
		readonly status: number,
		readonly code: string,
		message: string,
		readonly headers?: Record<string, string>,
	) {
		super(message);
		this.name = "ApiError";
	}

	toResponse(headers?: HeadersInit) {
		return Response.json(
			{ statusCode: this.status, name: this.code, message: this.message },
			{ status: this.status, headers: headers ?? this.headers },
		);
	}
}

/** An email of a batch as the API answers it: a batch is a 200, so each says how it went. */
export const batchItem = (r: { id: string; status: string; error?: ApiError }) => ({
	id: r.id,
	status: r.status,
	...(r.error ? { error: { name: r.error.code, message: r.error.message } } : {}),
});

/** An email refused for good (send.ts): it's on record as failed, and trying again adds another. */
export const isFinal = (error: unknown) =>
	error instanceof ApiError && ["send_failed", "message_rejected"].includes(error.code);

export const validation = (message: string) => new ApiError(422, "validation_error", message);
export const notFound = (what = "Resource") => new ApiError(404, "not_found", `${what} not found`);
