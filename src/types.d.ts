declare module "*.png" {
    const content: any;
    export default content;
}

declare module "*.svg" {
    const content: string;
    export default content;
}

declare module "*.webp" {
    const content: string;
    export default content;
}

declare module "*.webm" {
    const content: string;
    export default content;
}

declare module "*.scss" {
    const content: Record<string, string>;
    export default content;
}

declare module "*.css" {
    const content: Record<string, string>;
    export default content;
}

declare module "*?raw" {
    const content: string;
    export default content;
}

declare module "vm-browserify";

declare module "vega-lite" {
    export function compile(spec: any, options?: any): { spec: any };
}

declare module "virtual:df-react-runtime" {
    const source: string;
    export default source;
}
declare module "virtual:df-react-runtime/*" {
    const source: string;
    export default source;
}
