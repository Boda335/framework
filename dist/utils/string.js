export const safeId = (input) => input
    .toLowerCase()
    .replace(/[^a-z\s]/g, '')
    .trim()
    .replace(/\s+/g, '.');
//# sourceMappingURL=string.js.map