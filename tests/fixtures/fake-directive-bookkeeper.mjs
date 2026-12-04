// A stand-in for Stryker's instrumenter `directive-bookkeeper.js`: exports a
// `DirectiveBookkeeper` class whose prototype carries `processStrykerDirectives`,
// so the directive-alias installer can be driven end to end without patching the
// real Stryker class.
export class DirectiveBookkeeper {
    /** Nodes the original (un-patched) method received. */
    static received = [];

    processStrykerDirectives(node) {
        DirectiveBookkeeper.received.push(node);
    }
}
