/* tslint:disable */
/* eslint-disable */

export class Device {
    free(): void;
    [Symbol.dispose](): void;
    addMember(group_id: Uint8Array | number[], kp: Uint8Array | number[]): WasmCommit;
    applyPendingCommit(group_id: Uint8Array | number[]): void;
    /**
     * add: key packages; remove: identities (as from members()). Arrays of Uint8Array.
     */
    changeMembers(group_id: Uint8Array | number[], add: Uint8Array[], remove: Uint8Array[]): WasmCommit;
    clearPendingCommit(group_id: Uint8Array | number[]): void;
    createGroup(group_id: Uint8Array | number[]): void;
    deleteGroup(group_id: Uint8Array | number[]): void;
    encrypt(group_id: Uint8Array | number[], plaintext: Uint8Array | number[]): Uint8Array;
    epoch(group_id: Uint8Array | number[]): bigint;
    export(): Uint8Array;
    hasGroup(group_id: Uint8Array | number[]): boolean;
    join(welcome: Uint8Array | number[]): Uint8Array;
    keyPackage(): Uint8Array;
    /**
     * The group's members' identities ("user_id/device_id"), as UTF-8 strings.
     */
    members(group_id: Uint8Array | number[]): string[];
    constructor(identity: Uint8Array | number[]);
    process(group_id: Uint8Array | number[], message: Uint8Array | number[]): WasmReceived;
    removeMember(group_id: Uint8Array | number[], identity: Uint8Array | number[]): WasmCommit;
    static restore(saved: Uint8Array | number[]): Device;
}

export class WasmCommit {
    private constructor();
    free(): void;
    [Symbol.dispose](): void;
    readonly commit: Uint8Array;
    readonly welcome: Uint8Array | undefined;
}

export class WasmReceived {
    private constructor();
    free(): void;
    [Symbol.dispose](): void;
    readonly epoch: bigint;
    readonly kind: string;
    readonly plaintext: Uint8Array | undefined;
}
