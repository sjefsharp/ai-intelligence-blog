import { AsyncLocalStorage } from "node:async_hooks";

export type EditionWriteFence = <T>(publish: () => Promise<T>) => Promise<T>;

const activeWriteFence = new AsyncLocalStorage<EditionWriteFence>();

export function runWithEditionWriteFence<T>(
	fence: EditionWriteFence,
	operation: () => Promise<T> | T,
): Promise<T> {
	return activeWriteFence.run(fence, () => Promise.resolve(operation()));
}

export async function fencedWrite<T>(
	publish: () => Promise<T> | T,
): Promise<T> {
	const operation = async () => await publish();
	const fence = activeWriteFence.getStore();
	return fence ? fence(operation) : operation();
}
