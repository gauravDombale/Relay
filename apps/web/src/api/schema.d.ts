export interface paths {
    "/auth/login": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** Start signing in */
        get: {
            parameters: {
                query?: never;
                header?: never;
                path?: never;
                cookie?: never;
            };
            requestBody?: never;
            responses: {
                /** @description Default Response */
                200: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content?: never;
                };
            };
        };
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/auth/callback": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** Finish signing in */
        get: {
            parameters: {
                query?: never;
                header?: never;
                path?: never;
                cookie?: never;
            };
            requestBody?: never;
            responses: {
                /** @description Default Response */
                200: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content?: never;
                };
            };
        };
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/auth/logout": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /** End the session */
        post: {
            parameters: {
                query?: never;
                header?: never;
                path?: never;
                cookie?: never;
            };
            requestBody?: never;
            responses: {
                /** @description Default Response */
                200: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content?: never;
                };
            };
        };
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/me": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** Who am I, and which tenants can I use? */
        get: {
            parameters: {
                query?: never;
                header?: never;
                path?: never;
                cookie?: never;
            };
            requestBody?: never;
            responses: {
                /** @description Default Response */
                200: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            user: {
                                /** @description Lowercase UUID */
                                id: string;
                                email: string | null;
                                displayName: string | null;
                            } | null;
                            tenants: {
                                /** @description Lowercase UUID */
                                id: string;
                                name: string;
                                role: string;
                            }[];
                            csrfToken: string | null;
                        };
                    };
                };
                /** @description Default Response */
                "4XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            type: string;
                            title: string;
                            status: number;
                            /** @description Stable and safe to branch on */
                            code: string;
                            requestId: string;
                            detail?: string;
                            problems?: {
                                code: string;
                                path: string;
                                message: string;
                            }[];
                        };
                    };
                };
                /** @description Default Response */
                "5XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            type: string;
                            title: string;
                            status: number;
                            /** @description Stable and safe to branch on */
                            code: string;
                            requestId: string;
                            detail?: string;
                            problems?: {
                                code: string;
                                path: string;
                                message: string;
                            }[];
                        };
                    };
                };
            };
        };
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/tenants": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /** Create a tenant that you own */
        post: {
            parameters: {
                query?: never;
                header?: never;
                path?: never;
                cookie?: never;
            };
            requestBody: {
                content: {
                    "application/json": {
                        name: string;
                    };
                };
            };
            responses: {
                /** @description Default Response */
                201: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            /** @description Lowercase UUID */
                            id: string;
                            name: string;
                        };
                    };
                };
                /** @description Default Response */
                "4XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            type: string;
                            title: string;
                            status: number;
                            /** @description Stable and safe to branch on */
                            code: string;
                            requestId: string;
                            detail?: string;
                            problems?: {
                                code: string;
                                path: string;
                                message: string;
                            }[];
                        };
                    };
                };
                /** @description Default Response */
                "5XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            type: string;
                            title: string;
                            status: number;
                            /** @description Stable and safe to branch on */
                            code: string;
                            requestId: string;
                            detail?: string;
                            problems?: {
                                code: string;
                                path: string;
                                message: string;
                            }[];
                        };
                    };
                };
            };
        };
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/tenants/{tenantId}/members": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** List members */
        get: {
            parameters: {
                query?: never;
                header?: never;
                path: {
                    /** @description Lowercase UUID */
                    tenantId: string;
                };
                cookie?: never;
            };
            requestBody?: never;
            responses: {
                /** @description Default Response */
                200: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            items: {
                                /** @description Lowercase UUID */
                                userId: string;
                                email: string | null;
                                displayName: string | null;
                                role: string;
                                /** @description UTC time in ISO 8601 with microseconds */
                                createdAt: string;
                            }[];
                        };
                    };
                };
                /** @description Default Response */
                "4XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            type: string;
                            title: string;
                            status: number;
                            /** @description Stable and safe to branch on */
                            code: string;
                            requestId: string;
                            detail?: string;
                            problems?: {
                                code: string;
                                path: string;
                                message: string;
                            }[];
                        };
                    };
                };
                /** @description Default Response */
                "5XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            type: string;
                            title: string;
                            status: number;
                            /** @description Stable and safe to branch on */
                            code: string;
                            requestId: string;
                            detail?: string;
                            problems?: {
                                code: string;
                                path: string;
                                message: string;
                            }[];
                        };
                    };
                };
            };
        };
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/tenants/{tenantId}/members/{userId}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        /** Add a member or change their role */
        put: {
            parameters: {
                query?: never;
                header?: never;
                path: {
                    /** @description Lowercase UUID */
                    tenantId: string;
                    /** @description Lowercase UUID */
                    userId: string;
                };
                cookie?: never;
            };
            requestBody: {
                content: {
                    "application/json": {
                        role: "owner" | "admin" | "editor" | "viewer";
                    };
                };
            };
            responses: {
                /** @description Default Response */
                204: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content?: never;
                };
                /** @description Default Response */
                "4XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            type: string;
                            title: string;
                            status: number;
                            /** @description Stable and safe to branch on */
                            code: string;
                            requestId: string;
                            detail?: string;
                            problems?: {
                                code: string;
                                path: string;
                                message: string;
                            }[];
                        };
                    };
                };
                /** @description Default Response */
                "5XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            type: string;
                            title: string;
                            status: number;
                            /** @description Stable and safe to branch on */
                            code: string;
                            requestId: string;
                            detail?: string;
                            problems?: {
                                code: string;
                                path: string;
                                message: string;
                            }[];
                        };
                    };
                };
            };
        };
        post?: never;
        /** Remove a member */
        delete: {
            parameters: {
                query?: never;
                header?: never;
                path: {
                    /** @description Lowercase UUID */
                    tenantId: string;
                    /** @description Lowercase UUID */
                    userId: string;
                };
                cookie?: never;
            };
            requestBody?: never;
            responses: {
                /** @description Default Response */
                204: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content?: never;
                };
                /** @description Default Response */
                "4XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            type: string;
                            title: string;
                            status: number;
                            /** @description Stable and safe to branch on */
                            code: string;
                            requestId: string;
                            detail?: string;
                            problems?: {
                                code: string;
                                path: string;
                                message: string;
                            }[];
                        };
                    };
                };
                /** @description Default Response */
                "5XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            type: string;
                            title: string;
                            status: number;
                            /** @description Stable and safe to branch on */
                            code: string;
                            requestId: string;
                            detail?: string;
                            problems?: {
                                code: string;
                                path: string;
                                message: string;
                            }[];
                        };
                    };
                };
            };
        };
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/tenants/{tenantId}/api-tokens": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** List API tokens */
        get: {
            parameters: {
                query?: never;
                header?: never;
                path: {
                    /** @description Lowercase UUID */
                    tenantId: string;
                };
                cookie?: never;
            };
            requestBody?: never;
            responses: {
                /** @description Default Response */
                200: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            items: {
                                /** @description Lowercase UUID */
                                id: string;
                                name: string;
                                scopes: string[];
                                /** @description UTC time in ISO 8601 with microseconds */
                                createdAt: string;
                                /** @description UTC time in ISO 8601 with microseconds */
                                expiresAt: string;
                                revokedAt: string | null;
                            }[];
                        };
                    };
                };
                /** @description Default Response */
                "4XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            type: string;
                            title: string;
                            status: number;
                            /** @description Stable and safe to branch on */
                            code: string;
                            requestId: string;
                            detail?: string;
                            problems?: {
                                code: string;
                                path: string;
                                message: string;
                            }[];
                        };
                    };
                };
                /** @description Default Response */
                "5XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            type: string;
                            title: string;
                            status: number;
                            /** @description Stable and safe to branch on */
                            code: string;
                            requestId: string;
                            detail?: string;
                            problems?: {
                                code: string;
                                path: string;
                                message: string;
                            }[];
                        };
                    };
                };
            };
        };
        put?: never;
        /** Create an API token. The secret is shown once */
        post: {
            parameters: {
                query?: never;
                header?: never;
                path: {
                    /** @description Lowercase UUID */
                    tenantId: string;
                };
                cookie?: never;
            };
            requestBody: {
                content: {
                    "application/json": {
                        name: string;
                        scopes: ("workflow:read" | "workflow:write" | "run:read" | "run:write")[];
                        /** @description Defaults to 90 days */
                        lifetimeDays?: number;
                    };
                };
            };
            responses: {
                /** @description Default Response */
                201: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            /** @description Lowercase UUID */
                            id: string;
                            name: string;
                            scopes: string[];
                            /** @description UTC time in ISO 8601 with microseconds */
                            createdAt: string;
                            /** @description UTC time in ISO 8601 with microseconds */
                            expiresAt: string;
                            revokedAt: string | null;
                            /** @description Shown only in this response */
                            secret: string;
                        };
                    };
                };
                /** @description Default Response */
                "4XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            type: string;
                            title: string;
                            status: number;
                            /** @description Stable and safe to branch on */
                            code: string;
                            requestId: string;
                            detail?: string;
                            problems?: {
                                code: string;
                                path: string;
                                message: string;
                            }[];
                        };
                    };
                };
                /** @description Default Response */
                "5XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            type: string;
                            title: string;
                            status: number;
                            /** @description Stable and safe to branch on */
                            code: string;
                            requestId: string;
                            detail?: string;
                            problems?: {
                                code: string;
                                path: string;
                                message: string;
                            }[];
                        };
                    };
                };
            };
        };
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/tenants/{tenantId}/api-tokens/{tokenId}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        post?: never;
        /** Revoke an API token */
        delete: {
            parameters: {
                query?: never;
                header?: never;
                path: {
                    /** @description Lowercase UUID */
                    tenantId: string;
                    /** @description Lowercase UUID */
                    tokenId: string;
                };
                cookie?: never;
            };
            requestBody?: never;
            responses: {
                /** @description Default Response */
                204: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content?: never;
                };
                /** @description Default Response */
                "4XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            type: string;
                            title: string;
                            status: number;
                            /** @description Stable and safe to branch on */
                            code: string;
                            requestId: string;
                            detail?: string;
                            problems?: {
                                code: string;
                                path: string;
                                message: string;
                            }[];
                        };
                    };
                };
                /** @description Default Response */
                "5XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            type: string;
                            title: string;
                            status: number;
                            /** @description Stable and safe to branch on */
                            code: string;
                            requestId: string;
                            detail?: string;
                            problems?: {
                                code: string;
                                path: string;
                                message: string;
                            }[];
                        };
                    };
                };
            };
        };
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/tenants/{tenantId}/workflows": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** List workflows, newest first */
        get: {
            parameters: {
                query?: {
                    /** @description 1 to 100 */
                    limit?: string;
                    cursor?: string;
                };
                header?: never;
                path: {
                    /** @description Lowercase UUID */
                    tenantId: string;
                };
                cookie?: never;
            };
            requestBody?: never;
            responses: {
                /** @description Default Response */
                200: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            items: {
                                /** @description Lowercase UUID */
                                id: string;
                                name: string;
                                /** @description UTC time in ISO 8601 with microseconds */
                                createdAt: string;
                                latestVersion: number | null;
                            }[];
                            nextCursor: string | null;
                        };
                    };
                };
                /** @description Default Response */
                "4XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            type: string;
                            title: string;
                            status: number;
                            /** @description Stable and safe to branch on */
                            code: string;
                            requestId: string;
                            detail?: string;
                            problems?: {
                                code: string;
                                path: string;
                                message: string;
                            }[];
                        };
                    };
                };
                /** @description Default Response */
                "5XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            type: string;
                            title: string;
                            status: number;
                            /** @description Stable and safe to branch on */
                            code: string;
                            requestId: string;
                            detail?: string;
                            problems?: {
                                code: string;
                                path: string;
                                message: string;
                            }[];
                        };
                    };
                };
            };
        };
        put?: never;
        /** Create a workflow with its first draft */
        post: {
            parameters: {
                query?: never;
                header?: never;
                path: {
                    /** @description Lowercase UUID */
                    tenantId: string;
                };
                cookie?: never;
            };
            requestBody: {
                content: {
                    "application/json": {
                        name: string;
                        /** @description A workflow definition. See docs/low-level-design.md, section 1 */
                        definition?: {
                            [key: string]: unknown;
                        };
                    };
                };
            };
            responses: {
                /** @description Default Response */
                201: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            /** @description Lowercase UUID */
                            id: string;
                            name: string;
                            /** @description UTC time in ISO 8601 with microseconds */
                            createdAt: string;
                            latestVersion: number | null;
                        };
                    };
                };
                /** @description Default Response */
                "4XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            type: string;
                            title: string;
                            status: number;
                            /** @description Stable and safe to branch on */
                            code: string;
                            requestId: string;
                            detail?: string;
                            problems?: {
                                code: string;
                                path: string;
                                message: string;
                            }[];
                        };
                    };
                };
                /** @description Default Response */
                "5XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            type: string;
                            title: string;
                            status: number;
                            /** @description Stable and safe to branch on */
                            code: string;
                            requestId: string;
                            detail?: string;
                            problems?: {
                                code: string;
                                path: string;
                                message: string;
                            }[];
                        };
                    };
                };
            };
        };
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/tenants/{tenantId}/workflows/{workflowId}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** Get a workflow */
        get: {
            parameters: {
                query?: never;
                header?: never;
                path: {
                    /** @description Lowercase UUID */
                    tenantId: string;
                    /** @description Lowercase UUID */
                    workflowId: string;
                };
                cookie?: never;
            };
            requestBody?: never;
            responses: {
                /** @description Default Response */
                200: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            /** @description Lowercase UUID */
                            id: string;
                            name: string;
                            /** @description UTC time in ISO 8601 with microseconds */
                            createdAt: string;
                            latestVersion: number | null;
                        };
                    };
                };
                /** @description Default Response */
                "4XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            type: string;
                            title: string;
                            status: number;
                            /** @description Stable and safe to branch on */
                            code: string;
                            requestId: string;
                            detail?: string;
                            problems?: {
                                code: string;
                                path: string;
                                message: string;
                            }[];
                        };
                    };
                };
                /** @description Default Response */
                "5XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            type: string;
                            title: string;
                            status: number;
                            /** @description Stable and safe to branch on */
                            code: string;
                            requestId: string;
                            detail?: string;
                            problems?: {
                                code: string;
                                path: string;
                                message: string;
                            }[];
                        };
                    };
                };
            };
        };
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/tenants/{tenantId}/workflows/{workflowId}/draft": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** Get the draft. The ETag header identifies its revision */
        get: {
            parameters: {
                query?: never;
                header?: never;
                path: {
                    /** @description Lowercase UUID */
                    tenantId: string;
                    /** @description Lowercase UUID */
                    workflowId: string;
                };
                cookie?: never;
            };
            requestBody?: never;
            responses: {
                /** @description Default Response */
                200: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            revision: number;
                            /** @description A workflow definition. See docs/low-level-design.md, section 1 */
                            definition: {
                                [key: string]: unknown;
                            };
                            /** @description UTC time in ISO 8601 with microseconds */
                            updatedAt: string;
                        };
                    };
                };
                /** @description Default Response */
                "4XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            type: string;
                            title: string;
                            status: number;
                            /** @description Stable and safe to branch on */
                            code: string;
                            requestId: string;
                            detail?: string;
                            problems?: {
                                code: string;
                                path: string;
                                message: string;
                            }[];
                        };
                    };
                };
                /** @description Default Response */
                "5XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            type: string;
                            title: string;
                            status: number;
                            /** @description Stable and safe to branch on */
                            code: string;
                            requestId: string;
                            detail?: string;
                            problems?: {
                                code: string;
                                path: string;
                                message: string;
                            }[];
                        };
                    };
                };
            };
        };
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        /** Replace the draft definition. Answers 412 if someone else saved first */
        patch: {
            parameters: {
                query?: never;
                header?: {
                    /** @description Required. The ETag that you last read */
                    "if-match"?: string;
                };
                path: {
                    /** @description Lowercase UUID */
                    tenantId: string;
                    /** @description Lowercase UUID */
                    workflowId: string;
                };
                cookie?: never;
            };
            requestBody: {
                content: {
                    "application/json": {
                        /** @description A workflow definition. See docs/low-level-design.md, section 1 */
                        definition: {
                            [key: string]: unknown;
                        };
                    };
                };
            };
            responses: {
                /** @description Default Response */
                200: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            revision: number;
                            /** @description A workflow definition. See docs/low-level-design.md, section 1 */
                            definition: {
                                [key: string]: unknown;
                            };
                            /** @description UTC time in ISO 8601 with microseconds */
                            updatedAt: string;
                        };
                    };
                };
                /** @description Default Response */
                "4XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            type: string;
                            title: string;
                            status: number;
                            /** @description Stable and safe to branch on */
                            code: string;
                            requestId: string;
                            detail?: string;
                            problems?: {
                                code: string;
                                path: string;
                                message: string;
                            }[];
                        };
                    };
                };
                /** @description Default Response */
                "5XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            type: string;
                            title: string;
                            status: number;
                            /** @description Stable and safe to branch on */
                            code: string;
                            requestId: string;
                            detail?: string;
                            problems?: {
                                code: string;
                                path: string;
                                message: string;
                            }[];
                        };
                    };
                };
            };
        };
        trace?: never;
    };
    "/api/v1/tenants/{tenantId}/workflows/{workflowId}/validate": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /** Check the draft without publishing it */
        post: {
            parameters: {
                query?: never;
                header?: never;
                path: {
                    /** @description Lowercase UUID */
                    tenantId: string;
                    /** @description Lowercase UUID */
                    workflowId: string;
                };
                cookie?: never;
            };
            requestBody?: never;
            responses: {
                /** @description Default Response */
                200: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            revision: number;
                            contentHash: string;
                        };
                    };
                };
                /** @description Default Response */
                "4XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            type: string;
                            title: string;
                            status: number;
                            /** @description Stable and safe to branch on */
                            code: string;
                            requestId: string;
                            detail?: string;
                            problems?: {
                                code: string;
                                path: string;
                                message: string;
                            }[];
                        };
                    };
                };
                /** @description Default Response */
                "5XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            type: string;
                            title: string;
                            status: number;
                            /** @description Stable and safe to branch on */
                            code: string;
                            requestId: string;
                            detail?: string;
                            problems?: {
                                code: string;
                                path: string;
                                message: string;
                            }[];
                        };
                    };
                };
            };
        };
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/tenants/{tenantId}/workflows/{workflowId}/publish": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /** Publish the draft. Answers 200 if the latest version is already the same */
        post: {
            parameters: {
                query?: never;
                header?: {
                    /** @description Required. The ETag that you last read */
                    "if-match"?: string;
                };
                path: {
                    /** @description Lowercase UUID */
                    tenantId: string;
                    /** @description Lowercase UUID */
                    workflowId: string;
                };
                cookie?: never;
            };
            requestBody?: never;
            responses: {
                /** @description Default Response */
                200: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            /** @description Lowercase UUID */
                            id: string;
                            /** @description Lowercase UUID */
                            workflowId: string;
                            version: number;
                            /** @description SHA-256 of the RFC 8785 canonical JSON */
                            contentHash: string;
                            /** @description UTC time in ISO 8601 with microseconds */
                            publishedAt: string;
                            /** @description A workflow definition. See docs/low-level-design.md, section 1 */
                            definition: {
                                [key: string]: unknown;
                            };
                        };
                    };
                };
                /** @description Default Response */
                201: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            /** @description Lowercase UUID */
                            id: string;
                            /** @description Lowercase UUID */
                            workflowId: string;
                            version: number;
                            /** @description SHA-256 of the RFC 8785 canonical JSON */
                            contentHash: string;
                            /** @description UTC time in ISO 8601 with microseconds */
                            publishedAt: string;
                            /** @description A workflow definition. See docs/low-level-design.md, section 1 */
                            definition: {
                                [key: string]: unknown;
                            };
                        };
                    };
                };
                /** @description Default Response */
                "4XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            type: string;
                            title: string;
                            status: number;
                            /** @description Stable and safe to branch on */
                            code: string;
                            requestId: string;
                            detail?: string;
                            problems?: {
                                code: string;
                                path: string;
                                message: string;
                            }[];
                        };
                    };
                };
                /** @description Default Response */
                "5XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            type: string;
                            title: string;
                            status: number;
                            /** @description Stable and safe to branch on */
                            code: string;
                            requestId: string;
                            detail?: string;
                            problems?: {
                                code: string;
                                path: string;
                                message: string;
                            }[];
                        };
                    };
                };
            };
        };
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/tenants/{tenantId}/workflows/{workflowId}/versions": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** List the published versions, newest first */
        get: {
            parameters: {
                query?: {
                    /** @description 1 to 100 */
                    limit?: string;
                    cursor?: string;
                };
                header?: never;
                path: {
                    /** @description Lowercase UUID */
                    tenantId: string;
                    /** @description Lowercase UUID */
                    workflowId: string;
                };
                cookie?: never;
            };
            requestBody?: never;
            responses: {
                /** @description Default Response */
                200: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            items: {
                                version: number;
                                contentHash: string;
                                /** @description UTC time in ISO 8601 with microseconds */
                                publishedAt: string;
                            }[];
                            nextCursor: string | null;
                        };
                    };
                };
                /** @description Default Response */
                "4XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            type: string;
                            title: string;
                            status: number;
                            /** @description Stable and safe to branch on */
                            code: string;
                            requestId: string;
                            detail?: string;
                            problems?: {
                                code: string;
                                path: string;
                                message: string;
                            }[];
                        };
                    };
                };
                /** @description Default Response */
                "5XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            type: string;
                            title: string;
                            status: number;
                            /** @description Stable and safe to branch on */
                            code: string;
                            requestId: string;
                            detail?: string;
                            problems?: {
                                code: string;
                                path: string;
                                message: string;
                            }[];
                        };
                    };
                };
            };
        };
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/tenants/{tenantId}/task-types": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** List the task types that a definition may use */
        get: {
            parameters: {
                query?: never;
                header?: never;
                path: {
                    /** @description Lowercase UUID */
                    tenantId: string;
                };
                cookie?: never;
            };
            requestBody?: never;
            responses: {
                /** @description Default Response */
                200: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            items: {
                                type: string;
                                version: number;
                                /** @description PURE, IDEMPOTENT or NON_IDEMPOTENT */
                                effectClass: string;
                                /** @description What `config` of such a task may contain. See ADR 0009 */
                                configSchema: {
                                    [key: string]: unknown;
                                };
                            }[];
                        };
                    };
                };
                /** @description Default Response */
                "4XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            type: string;
                            title: string;
                            status: number;
                            /** @description Stable and safe to branch on */
                            code: string;
                            requestId: string;
                            detail?: string;
                            problems?: {
                                code: string;
                                path: string;
                                message: string;
                            }[];
                        };
                    };
                };
                /** @description Default Response */
                "5XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            type: string;
                            title: string;
                            status: number;
                            /** @description Stable and safe to branch on */
                            code: string;
                            requestId: string;
                            detail?: string;
                            problems?: {
                                code: string;
                                path: string;
                                message: string;
                            }[];
                        };
                    };
                };
            };
        };
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/tenants/{tenantId}/workflows/{workflowId}/versions/{version}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** Get a published version. It never changes */
        get: {
            parameters: {
                query?: never;
                header?: never;
                path: {
                    /** @description Lowercase UUID */
                    tenantId: string;
                    /** @description Lowercase UUID */
                    workflowId: string;
                    version: string;
                };
                cookie?: never;
            };
            requestBody?: never;
            responses: {
                /** @description Default Response */
                200: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            /** @description Lowercase UUID */
                            id: string;
                            /** @description Lowercase UUID */
                            workflowId: string;
                            version: number;
                            /** @description SHA-256 of the RFC 8785 canonical JSON */
                            contentHash: string;
                            /** @description UTC time in ISO 8601 with microseconds */
                            publishedAt: string;
                            /** @description A workflow definition. See docs/low-level-design.md, section 1 */
                            definition: {
                                [key: string]: unknown;
                            };
                        };
                    };
                };
                /** @description Default Response */
                "4XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            type: string;
                            title: string;
                            status: number;
                            /** @description Stable and safe to branch on */
                            code: string;
                            requestId: string;
                            detail?: string;
                            problems?: {
                                code: string;
                                path: string;
                                message: string;
                            }[];
                        };
                    };
                };
                /** @description Default Response */
                "5XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            type: string;
                            title: string;
                            status: number;
                            /** @description Stable and safe to branch on */
                            code: string;
                            requestId: string;
                            detail?: string;
                            problems?: {
                                code: string;
                                path: string;
                                message: string;
                            }[];
                        };
                    };
                };
            };
        };
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/tenants/{tenantId}/audit-events": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** List audit events, newest first */
        get: {
            parameters: {
                query?: {
                    /** @description 1 to 100 */
                    limit?: string;
                    cursor?: string;
                };
                header?: never;
                path: {
                    /** @description Lowercase UUID */
                    tenantId: string;
                };
                cookie?: never;
            };
            requestBody?: never;
            responses: {
                /** @description Default Response */
                200: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            items: {
                                /** @description Lowercase UUID */
                                id: string;
                                /** @description UTC time in ISO 8601 with microseconds */
                                at: string;
                                actorKind: string;
                                actorId: string | null;
                                actorName: string | null;
                                action: string;
                                resourceType: string;
                                resourceId: string | null;
                                outcome: string;
                                requestId: string | null;
                                details: {
                                    [key: string]: unknown;
                                };
                            }[];
                            nextCursor: string | null;
                        };
                    };
                };
                /** @description Default Response */
                "4XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            type: string;
                            title: string;
                            status: number;
                            /** @description Stable and safe to branch on */
                            code: string;
                            requestId: string;
                            detail?: string;
                            problems?: {
                                code: string;
                                path: string;
                                message: string;
                            }[];
                        };
                    };
                };
                /** @description Default Response */
                "5XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            type: string;
                            title: string;
                            status: number;
                            /** @description Stable and safe to branch on */
                            code: string;
                            requestId: string;
                            detail?: string;
                            problems?: {
                                code: string;
                                path: string;
                                message: string;
                            }[];
                        };
                    };
                };
            };
        };
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/tenants/{tenantId}/workflows/{workflowId}/runs": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /** Start a run. Repeating a request with the same key returns the same run */
        post: {
            parameters: {
                query?: never;
                header: {
                    /** @description Chosen by the client, for example a UUID. Remembered for 24 hours */
                    "idempotency-key": string;
                };
                path: {
                    /** @description Lowercase UUID */
                    tenantId: string;
                    /** @description Lowercase UUID */
                    workflowId: string;
                };
                cookie?: never;
            };
            requestBody: {
                content: {
                    "application/json": {
                        /** @description Defaults to the latest */
                        version?: number;
                        input?: {
                            [key: string]: unknown;
                        };
                    };
                };
            };
            responses: {
                /** @description Default Response */
                202: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            /** @description Lowercase UUID */
                            id: string;
                            /** @description Lowercase UUID */
                            workflowId: string;
                            version: number;
                            /** @description QUEUED, RUNNING, PAUSED, CANCELLING, SUCCEEDED, FAILED or CANCELLED */
                            status: string;
                            /** @description UTC time in ISO 8601 with microseconds */
                            createdAt: string;
                        };
                    };
                };
                /** @description Default Response */
                "4XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            type: string;
                            title: string;
                            status: number;
                            /** @description Stable and safe to branch on */
                            code: string;
                            requestId: string;
                            detail?: string;
                            problems?: {
                                code: string;
                                path: string;
                                message: string;
                            }[];
                        };
                    };
                };
                /** @description Default Response */
                "5XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            type: string;
                            title: string;
                            status: number;
                            /** @description Stable and safe to branch on */
                            code: string;
                            requestId: string;
                            detail?: string;
                            problems?: {
                                code: string;
                                path: string;
                                message: string;
                            }[];
                        };
                    };
                };
            };
        };
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/tenants/{tenantId}/runs/{runId}/rerun": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /** Run an ended run again, as a new run with the same version and input. Answers 409 ACKNOWLEDGEMENT_REQUIRED if an effect may have happened and nobody has checked it */
        post: {
            parameters: {
                query?: never;
                header: {
                    /** @description Chosen by the client, for example a UUID. Remembered for 24 hours */
                    "idempotency-key": string;
                };
                path: {
                    /** @description Lowercase UUID */
                    tenantId: string;
                    /** @description Lowercase UUID */
                    runId: string;
                };
                cookie?: never;
            };
            requestBody: {
                content: {
                    "application/json": {
                        /** @description FROM_FAILED keeps the outputs of tasks that succeeded and runs the others. FULL runs every task again, so effects outside Relay happen again */
                        mode: "FULL" | "FROM_FAILED";
                        /** @description Node IDs of tasks that did not succeed but whose effect may have happened. Name them only after checking with the provider. Only admins and owners may do this. Recorded in the audit log */
                        acknowledge?: string[];
                    };
                };
            };
            responses: {
                /** @description Default Response */
                202: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            /** @description Lowercase UUID */
                            id: string;
                            /** @description Lowercase UUID */
                            workflowId: string;
                            version: number;
                            /** @description QUEUED, RUNNING, PAUSED, CANCELLING, SUCCEEDED, FAILED or CANCELLED */
                            status: string;
                            /** @description UTC time in ISO 8601 with microseconds */
                            createdAt: string;
                        };
                    };
                };
                /** @description Default Response */
                "4XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            type: string;
                            title: string;
                            status: number;
                            /** @description Stable and safe to branch on */
                            code: string;
                            requestId: string;
                            detail?: string;
                            problems?: {
                                code: string;
                                path: string;
                                message: string;
                            }[];
                        };
                    };
                };
                /** @description Default Response */
                "5XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            type: string;
                            title: string;
                            status: number;
                            /** @description Stable and safe to branch on */
                            code: string;
                            requestId: string;
                            detail?: string;
                            problems?: {
                                code: string;
                                path: string;
                                message: string;
                            }[];
                        };
                    };
                };
            };
        };
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/tenants/{tenantId}/runs/{runId}/cancel": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /** Cancel a run. Running tasks are asked to stop, and effects that already happened are not undone. Repeating a cancel changes nothing */
        post: {
            parameters: {
                query?: never;
                header?: never;
                path: {
                    /** @description Lowercase UUID */
                    tenantId: string;
                    /** @description Lowercase UUID */
                    runId: string;
                };
                cookie?: never;
            };
            requestBody: {
                content: {
                    "application/json": {
                        /** @description Shown to everyone who can see the run */
                        reason?: string;
                    };
                };
            };
            responses: {
                /** @description Default Response */
                200: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            /** @description Lowercase UUID */
                            id: string;
                            /** @description QUEUED, RUNNING, PAUSED, CANCELLING, SUCCEEDED, FAILED or CANCELLED */
                            status: string;
                        };
                    };
                };
                /** @description Default Response */
                "4XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            type: string;
                            title: string;
                            status: number;
                            /** @description Stable and safe to branch on */
                            code: string;
                            requestId: string;
                            detail?: string;
                            problems?: {
                                code: string;
                                path: string;
                                message: string;
                            }[];
                        };
                    };
                };
                /** @description Default Response */
                "5XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            type: string;
                            title: string;
                            status: number;
                            /** @description Stable and safe to branch on */
                            code: string;
                            requestId: string;
                            detail?: string;
                            problems?: {
                                code: string;
                                path: string;
                                message: string;
                            }[];
                        };
                    };
                };
            };
        };
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/tenants/{tenantId}/runs/{runId}/pause": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /** Pause a run. No further task starts. Running tasks may finish, and if they are the last ones, the run ends. Repeating a pause changes nothing */
        post: {
            parameters: {
                query?: never;
                header?: never;
                path: {
                    /** @description Lowercase UUID */
                    tenantId: string;
                    /** @description Lowercase UUID */
                    runId: string;
                };
                cookie?: never;
            };
            requestBody: {
                content: {
                    "application/json": Record<string, never>;
                };
            };
            responses: {
                /** @description Default Response */
                200: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            /** @description Lowercase UUID */
                            id: string;
                            /** @description QUEUED, RUNNING, PAUSED, CANCELLING, SUCCEEDED, FAILED or CANCELLED */
                            status: string;
                        };
                    };
                };
                /** @description Default Response */
                "4XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            type: string;
                            title: string;
                            status: number;
                            /** @description Stable and safe to branch on */
                            code: string;
                            requestId: string;
                            detail?: string;
                            problems?: {
                                code: string;
                                path: string;
                                message: string;
                            }[];
                        };
                    };
                };
                /** @description Default Response */
                "5XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            type: string;
                            title: string;
                            status: number;
                            /** @description Stable and safe to branch on */
                            code: string;
                            requestId: string;
                            detail?: string;
                            problems?: {
                                code: string;
                                path: string;
                                message: string;
                            }[];
                        };
                    };
                };
            };
        };
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/tenants/{tenantId}/runs/{runId}/resume": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /** Resume a paused run. Resuming a run that is not paused changes nothing */
        post: {
            parameters: {
                query?: never;
                header?: never;
                path: {
                    /** @description Lowercase UUID */
                    tenantId: string;
                    /** @description Lowercase UUID */
                    runId: string;
                };
                cookie?: never;
            };
            requestBody: {
                content: {
                    "application/json": Record<string, never>;
                };
            };
            responses: {
                /** @description Default Response */
                200: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            /** @description Lowercase UUID */
                            id: string;
                            /** @description QUEUED, RUNNING, PAUSED, CANCELLING, SUCCEEDED, FAILED or CANCELLED */
                            status: string;
                        };
                    };
                };
                /** @description Default Response */
                "4XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            type: string;
                            title: string;
                            status: number;
                            /** @description Stable and safe to branch on */
                            code: string;
                            requestId: string;
                            detail?: string;
                            problems?: {
                                code: string;
                                path: string;
                                message: string;
                            }[];
                        };
                    };
                };
                /** @description Default Response */
                "5XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            type: string;
                            title: string;
                            status: number;
                            /** @description Stable and safe to branch on */
                            code: string;
                            requestId: string;
                            detail?: string;
                            problems?: {
                                code: string;
                                path: string;
                                message: string;
                            }[];
                        };
                    };
                };
            };
        };
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/tenants/{tenantId}/runs/{runId}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** Get a run */
        get: {
            parameters: {
                query?: never;
                header?: never;
                path: {
                    /** @description Lowercase UUID */
                    tenantId: string;
                    /** @description Lowercase UUID */
                    runId: string;
                };
                cookie?: never;
            };
            requestBody?: never;
            responses: {
                /** @description Default Response */
                200: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            /** @description Lowercase UUID */
                            id: string;
                            /** @description Lowercase UUID */
                            workflowId: string;
                            /** @description The current name, also for older runs */
                            workflowName: string;
                            version: number;
                            /** @description QUEUED, RUNNING, PAUSED, CANCELLING, SUCCEEDED, FAILED or CANCELLED */
                            status: string;
                            /** @description Tasks in the run */
                            total: number;
                            succeeded: number;
                            failed: number;
                            unfinished: number;
                            cancelReason: string | null;
                            /** @description UTC time in ISO 8601 with microseconds */
                            createdAt: string;
                            /** @description UTC time at which Relay cancels the run if it is still open */
                            deadlineAt: string;
                            startedAt: string | null;
                            finishedAt: string | null;
                            rerunOf: string | null;
                            rerunMode: string | null;
                            input: {
                                [key: string]: unknown;
                            };
                        };
                    };
                };
                /** @description Default Response */
                "4XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            type: string;
                            title: string;
                            status: number;
                            /** @description Stable and safe to branch on */
                            code: string;
                            requestId: string;
                            detail?: string;
                            problems?: {
                                code: string;
                                path: string;
                                message: string;
                            }[];
                        };
                    };
                };
                /** @description Default Response */
                "5XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            type: string;
                            title: string;
                            status: number;
                            /** @description Stable and safe to branch on */
                            code: string;
                            requestId: string;
                            detail?: string;
                            problems?: {
                                code: string;
                                path: string;
                                message: string;
                            }[];
                        };
                    };
                };
            };
        };
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/tenants/{tenantId}/runs": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** List or search runs, newest first */
        get: {
            parameters: {
                query?: {
                    /** @description 1 to 100 */
                    limit?: string;
                    cursor?: string;
                    /** @description OPEN means every run that has not ended */
                    status?: "OPEN" | "QUEUED" | "RUNNING" | "PAUSED" | "CANCELLING" | "SUCCEEDED" | "FAILED" | "CANCELLED";
                    /** @description Lowercase UUID */
                    workflowId?: string;
                    /** @description UTC time in ISO 8601. Runs from this moment on */
                    createdFrom?: string;
                    /** @description UTC time in ISO 8601. Runs before this moment */
                    createdBefore?: string;
                };
                header?: never;
                path: {
                    /** @description Lowercase UUID */
                    tenantId: string;
                };
                cookie?: never;
            };
            requestBody?: never;
            responses: {
                /** @description Default Response */
                200: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            items: {
                                /** @description Lowercase UUID */
                                id: string;
                                /** @description Lowercase UUID */
                                workflowId: string;
                                /** @description The current name, also for older runs */
                                workflowName: string;
                                version: number;
                                /** @description QUEUED, RUNNING, PAUSED, CANCELLING, SUCCEEDED, FAILED or CANCELLED */
                                status: string;
                                /** @description Tasks in the run */
                                total: number;
                                succeeded: number;
                                failed: number;
                                unfinished: number;
                                cancelReason: string | null;
                                /** @description UTC time in ISO 8601 with microseconds */
                                createdAt: string;
                                /** @description UTC time at which Relay cancels the run if it is still open */
                                deadlineAt: string;
                                startedAt: string | null;
                                finishedAt: string | null;
                                rerunOf: string | null;
                                rerunMode: string | null;
                            }[];
                            nextCursor: string | null;
                        };
                    };
                };
                /** @description Default Response */
                "4XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            type: string;
                            title: string;
                            status: number;
                            /** @description Stable and safe to branch on */
                            code: string;
                            requestId: string;
                            detail?: string;
                            problems?: {
                                code: string;
                                path: string;
                                message: string;
                            }[];
                        };
                    };
                };
                /** @description Default Response */
                "5XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            type: string;
                            title: string;
                            status: number;
                            /** @description Stable and safe to branch on */
                            code: string;
                            requestId: string;
                            detail?: string;
                            problems?: {
                                code: string;
                                path: string;
                                message: string;
                            }[];
                        };
                    };
                };
            };
        };
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/tenants/{tenantId}/runs/{runId}/tasks": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** List all tasks of a run, without their outputs */
        get: {
            parameters: {
                query?: never;
                header?: never;
                path: {
                    /** @description Lowercase UUID */
                    tenantId: string;
                    /** @description Lowercase UUID */
                    runId: string;
                };
                cookie?: never;
            };
            requestBody?: never;
            responses: {
                /** @description Default Response */
                200: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            items: {
                                /** @description Lowercase UUID */
                                id: string;
                                /** @description Lowercase UUID */
                                runId: string;
                                nodeId: string;
                                /** @description BLOCKED, READY, RUNNING, RETRY_WAIT, SUCCEEDED, FAILED, SKIPPED or CANCELLED */
                                state: string;
                                handlerType: string;
                                handlerVersion: number;
                                /** @description PURE, IDEMPOTENT or NON_IDEMPOTENT */
                                effectClass: string;
                                /** @description Attempts started so far */
                                attempts: number;
                                maxAttempts: number;
                                retryAt: string | null;
                                error: {
                                    /** @description Stable and safe to branch on */
                                    code: string;
                                    message: string;
                                } | null;
                                finishedAt: string | null;
                                /** @description True if the output was taken from the earlier run, without an attempt */
                                imported: boolean;
                                /** @description Ready, but waiting for a pause to end or for the maxActiveTasks of its run */
                                held: boolean;
                            }[];
                        };
                    };
                };
                /** @description Default Response */
                "4XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            type: string;
                            title: string;
                            status: number;
                            /** @description Stable and safe to branch on */
                            code: string;
                            requestId: string;
                            detail?: string;
                            problems?: {
                                code: string;
                                path: string;
                                message: string;
                            }[];
                        };
                    };
                };
                /** @description Default Response */
                "5XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            type: string;
                            title: string;
                            status: number;
                            /** @description Stable and safe to branch on */
                            code: string;
                            requestId: string;
                            detail?: string;
                            problems?: {
                                code: string;
                                path: string;
                                message: string;
                            }[];
                        };
                    };
                };
            };
        };
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/tenants/{tenantId}/runs/{runId}/events": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** List what happened in a run, oldest first */
        get: {
            parameters: {
                query?: {
                    /** @description 1 to 100 */
                    limit?: string;
                    /** @description The last event already seen */
                    after?: string;
                };
                header?: never;
                path: {
                    /** @description Lowercase UUID */
                    tenantId: string;
                    /** @description Lowercase UUID */
                    runId: string;
                };
                cookie?: never;
            };
            requestBody?: never;
            responses: {
                /** @description Default Response */
                200: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            items: {
                                /** @description Counts from 1 without gaps in each run */
                                seq: string;
                                type: string;
                                payloadVersion: number;
                                payload: {
                                    [key: string]: unknown;
                                };
                                /** @description UTC time in ISO 8601 with microseconds */
                                at: string;
                            }[];
                            /** @description Send as `after` to continue, also when polling */
                            nextAfter: string;
                            hasMore: boolean;
                        };
                    };
                };
                /** @description Default Response */
                "4XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            type: string;
                            title: string;
                            status: number;
                            /** @description Stable and safe to branch on */
                            code: string;
                            requestId: string;
                            detail?: string;
                            problems?: {
                                code: string;
                                path: string;
                                message: string;
                            }[];
                        };
                    };
                };
                /** @description Default Response */
                "5XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            type: string;
                            title: string;
                            status: number;
                            /** @description Stable and safe to branch on */
                            code: string;
                            requestId: string;
                            detail?: string;
                            problems?: {
                                code: string;
                                path: string;
                                message: string;
                            }[];
                        };
                    };
                };
            };
        };
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/tenants/{tenantId}/failed-tasks": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** List the tasks of all runs that failed for good, the latest first. Skipped and cancelled tasks are not included. A task stays in the list after a rerun */
        get: {
            parameters: {
                query?: {
                    /** @description 1 to 100 */
                    limit?: string;
                    cursor?: string;
                };
                header?: never;
                path: {
                    /** @description Lowercase UUID */
                    tenantId: string;
                };
                cookie?: never;
            };
            requestBody?: never;
            responses: {
                /** @description Default Response */
                200: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            items: {
                                /** @description Lowercase UUID */
                                id: string;
                                /** @description Lowercase UUID */
                                runId: string;
                                /** @description Lowercase UUID */
                                workflowId: string;
                                workflowName: string;
                                version: number;
                                nodeId: string;
                                handlerType: string;
                                /** @description PURE, IDEMPOTENT or NON_IDEMPOTENT */
                                effectClass: string;
                                attempts: number;
                                maxAttempts: number;
                                /** @description REVIEW_REQUIRED means that the effect may have happened. Check it with the provider before running the task again */
                                error: {
                                    /** @description Stable and safe to branch on */
                                    code: string;
                                    message: string;
                                };
                                /** @description UTC time in ISO 8601 with microseconds */
                                failedAt: string;
                            }[];
                            nextCursor: string | null;
                        };
                    };
                };
                /** @description Default Response */
                "4XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            type: string;
                            title: string;
                            status: number;
                            /** @description Stable and safe to branch on */
                            code: string;
                            requestId: string;
                            detail?: string;
                            problems?: {
                                code: string;
                                path: string;
                                message: string;
                            }[];
                        };
                    };
                };
                /** @description Default Response */
                "5XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            type: string;
                            title: string;
                            status: number;
                            /** @description Stable and safe to branch on */
                            code: string;
                            requestId: string;
                            detail?: string;
                            problems?: {
                                code: string;
                                path: string;
                                message: string;
                            }[];
                        };
                    };
                };
            };
        };
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/tenants/{tenantId}/tasks/{taskId}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** Get a task with its output */
        get: {
            parameters: {
                query?: never;
                header?: never;
                path: {
                    /** @description Lowercase UUID */
                    tenantId: string;
                    /** @description Lowercase UUID */
                    taskId: string;
                };
                cookie?: never;
            };
            requestBody?: never;
            responses: {
                /** @description Default Response */
                200: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            /** @description Lowercase UUID */
                            id: string;
                            /** @description Lowercase UUID */
                            runId: string;
                            nodeId: string;
                            /** @description BLOCKED, READY, RUNNING, RETRY_WAIT, SUCCEEDED, FAILED, SKIPPED or CANCELLED */
                            state: string;
                            handlerType: string;
                            handlerVersion: number;
                            /** @description PURE, IDEMPOTENT or NON_IDEMPOTENT */
                            effectClass: string;
                            /** @description Attempts started so far */
                            attempts: number;
                            maxAttempts: number;
                            retryAt: string | null;
                            error: {
                                /** @description Stable and safe to branch on */
                                code: string;
                                message: string;
                            } | null;
                            finishedAt: string | null;
                            /** @description True if the output was taken from the earlier run, without an attempt */
                            imported: boolean;
                            /** @description Ready, but waiting for a pause to end or for the maxActiveTasks of its run */
                            held: boolean;
                            output: {
                                [key: string]: unknown;
                            } | null;
                        };
                    };
                };
                /** @description Default Response */
                "4XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            type: string;
                            title: string;
                            status: number;
                            /** @description Stable and safe to branch on */
                            code: string;
                            requestId: string;
                            detail?: string;
                            problems?: {
                                code: string;
                                path: string;
                                message: string;
                            }[];
                        };
                    };
                };
                /** @description Default Response */
                "5XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            type: string;
                            title: string;
                            status: number;
                            /** @description Stable and safe to branch on */
                            code: string;
                            requestId: string;
                            detail?: string;
                            problems?: {
                                code: string;
                                path: string;
                                message: string;
                            }[];
                        };
                    };
                };
            };
        };
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/tenants/{tenantId}/tasks/{taskId}/attempts": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** List all attempts of a task, oldest first */
        get: {
            parameters: {
                query?: never;
                header?: never;
                path: {
                    /** @description Lowercase UUID */
                    tenantId: string;
                    /** @description Lowercase UUID */
                    taskId: string;
                };
                cookie?: never;
            };
            requestBody?: never;
            responses: {
                /** @description Default Response */
                200: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            items: {
                                attempt: number;
                                /** @description Lowercase UUID */
                                workerId: string;
                                /** @description UTC time in ISO 8601 with microseconds */
                                startedAt: string;
                                finishedAt: string | null;
                                outcome: string | null;
                                error: {
                                    /** @description Stable and safe to branch on */
                                    code: string;
                                    message: string;
                                } | null;
                            }[];
                        };
                    };
                };
                /** @description Default Response */
                "4XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            type: string;
                            title: string;
                            status: number;
                            /** @description Stable and safe to branch on */
                            code: string;
                            requestId: string;
                            detail?: string;
                            problems?: {
                                code: string;
                                path: string;
                                message: string;
                            }[];
                        };
                    };
                };
                /** @description Default Response */
                "5XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            type: string;
                            title: string;
                            status: number;
                            /** @description Stable and safe to branch on */
                            code: string;
                            requestId: string;
                            detail?: string;
                            problems?: {
                                code: string;
                                path: string;
                                message: string;
                            }[];
                        };
                    };
                };
            };
        };
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/tenants/{tenantId}/runs/{runId}/events/stream": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * Follow the events of a run as server-sent events
         * @description Sends the events after `Last-Event-ID`, or after `after`, and then each new one within about a second. `end` means that the run has finished. `resync` means that events are no longer stored, so read the run again. `heartbeat` only shows that the stream lives.
         */
        get: {
            parameters: {
                query?: {
                    /** @description The last event already seen */
                    after?: string;
                };
                header?: {
                    /** @description The last event already seen */
                    "last-event-id"?: string;
                };
                path: {
                    /** @description Lowercase UUID */
                    tenantId: string;
                    /** @description Lowercase UUID */
                    runId: string;
                };
                cookie?: never;
            };
            requestBody?: never;
            responses: {
                /** @description Each message is one event, as in the list of events */
                200: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "text/event-stream": string;
                    };
                };
                /** @description Default Response */
                "4XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            type: string;
                            title: string;
                            status: number;
                            /** @description Stable and safe to branch on */
                            code: string;
                            requestId: string;
                            detail?: string;
                            problems?: {
                                code: string;
                                path: string;
                                message: string;
                            }[];
                        };
                    };
                };
                /** @description Default Response */
                "5XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            type: string;
                            title: string;
                            status: number;
                            /** @description Stable and safe to branch on */
                            code: string;
                            requestId: string;
                            detail?: string;
                            problems?: {
                                code: string;
                                path: string;
                                message: string;
                            }[];
                        };
                    };
                };
            };
        };
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/tenants/{tenantId}/limits": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** What the tenant may use, and what it uses now */
        get: {
            parameters: {
                query?: never;
                header?: never;
                path: {
                    /** @description Lowercase UUID */
                    tenantId: string;
                };
                cookie?: never;
            };
            requestBody?: never;
            responses: {
                /** @description Default Response */
                200: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            activeTasks: {
                                limit: number;
                                used: number;
                            };
                            openRuns: {
                                limit: number;
                                used: number;
                            };
                            readyTasks: {
                                limit: number;
                                used: number;
                            };
                            /** @description Definitions, inputs and outputs, and an estimate for the history of each task */
                            storedBytes: {
                                limit: number;
                                used: number;
                            };
                            /** @description Only the types that have a limit */
                            taskTypes: {
                                type: string;
                                limit: number;
                                used: number;
                            }[];
                        };
                    };
                };
                /** @description Default Response */
                "4XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            type: string;
                            title: string;
                            status: number;
                            /** @description Stable and safe to branch on */
                            code: string;
                            requestId: string;
                            detail?: string;
                            problems?: {
                                code: string;
                                path: string;
                                message: string;
                            }[];
                        };
                    };
                };
                /** @description Default Response */
                "5XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            type: string;
                            title: string;
                            status: number;
                            /** @description Stable and safe to branch on */
                            code: string;
                            requestId: string;
                            detail?: string;
                            problems?: {
                                code: string;
                                path: string;
                                message: string;
                            }[];
                        };
                    };
                };
            };
        };
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/tenants/{tenantId}/limits/task-types/{type}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        /** Limit how many tasks of one type run at the same time */
        put: {
            parameters: {
                query?: never;
                header?: never;
                path: {
                    /** @description Lowercase UUID */
                    tenantId: string;
                    type: string;
                };
                cookie?: never;
            };
            requestBody: {
                content: {
                    "application/json": {
                        /** @description Tasks of this type that may run at the same time, over all runs */
                        maxActive: number;
                    };
                };
            };
            responses: {
                /** @description Default Response */
                204: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content?: never;
                };
                /** @description Default Response */
                "4XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            type: string;
                            title: string;
                            status: number;
                            /** @description Stable and safe to branch on */
                            code: string;
                            requestId: string;
                            detail?: string;
                            problems?: {
                                code: string;
                                path: string;
                                message: string;
                            }[];
                        };
                    };
                };
                /** @description Default Response */
                "5XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            type: string;
                            title: string;
                            status: number;
                            /** @description Stable and safe to branch on */
                            code: string;
                            requestId: string;
                            detail?: string;
                            problems?: {
                                code: string;
                                path: string;
                                message: string;
                            }[];
                        };
                    };
                };
            };
        };
        post?: never;
        /** Remove the limit of one task type */
        delete: {
            parameters: {
                query?: never;
                header?: never;
                path: {
                    /** @description Lowercase UUID */
                    tenantId: string;
                    type: string;
                };
                cookie?: never;
            };
            requestBody?: never;
            responses: {
                /** @description Default Response */
                204: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content?: never;
                };
                /** @description Default Response */
                "4XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            type: string;
                            title: string;
                            status: number;
                            /** @description Stable and safe to branch on */
                            code: string;
                            requestId: string;
                            detail?: string;
                            problems?: {
                                code: string;
                                path: string;
                                message: string;
                            }[];
                        };
                    };
                };
                /** @description Default Response */
                "5XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            type: string;
                            title: string;
                            status: number;
                            /** @description Stable and safe to branch on */
                            code: string;
                            requestId: string;
                            detail?: string;
                            problems?: {
                                code: string;
                                path: string;
                                message: string;
                            }[];
                        };
                    };
                };
            };
        };
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/tenants/{tenantId}/workers": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** List the workers of the last hour, and the task types of this tenant that run or wait */
        get: {
            parameters: {
                query?: never;
                header?: never;
                path: {
                    /** @description Lowercase UUID */
                    tenantId: string;
                };
                cookie?: never;
            };
            requestBody?: never;
            responses: {
                /** @description Default Response */
                200: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            /** @description At most 100, running ones first */
                            workers: {
                                /** @description Lowercase UUID */
                                id: string;
                                /** @description RUNNING, STOPPING, STOPPED, or SILENT if it has not reported for 30 seconds */
                                state: string;
                                /** @description Tasks that it may run at the same time */
                                slots: number;
                                /** @description Tasks of this tenant that it runs now. Workers serve all tenants */
                                running: number;
                                /** @description UTC time in ISO 8601 with microseconds */
                                startedAt: string;
                                /** @description UTC time in ISO 8601 with microseconds */
                                lastSeenAt: string;
                                taskTypes: {
                                    type: string;
                                    version: number;
                                }[];
                            }[];
                            /** @description Only the types that this tenant uses now */
                            taskTypes: {
                                type: string;
                                version: number;
                                /** @description Ready tasks that a worker may take now */
                                waiting: number;
                                running: number;
                                waitingSince: string | null;
                                /** @description Running workers that support this type. With 0, its tasks cannot start */
                                workers: number;
                            }[];
                        };
                    };
                };
                /** @description Default Response */
                "4XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            type: string;
                            title: string;
                            status: number;
                            /** @description Stable and safe to branch on */
                            code: string;
                            requestId: string;
                            detail?: string;
                            problems?: {
                                code: string;
                                path: string;
                                message: string;
                            }[];
                        };
                    };
                };
                /** @description Default Response */
                "5XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            type: string;
                            title: string;
                            status: number;
                            /** @description Stable and safe to branch on */
                            code: string;
                            requestId: string;
                            detail?: string;
                            problems?: {
                                code: string;
                                path: string;
                                message: string;
                            }[];
                        };
                    };
                };
            };
        };
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/tenants/{tenantId}/schedules": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** List schedules, newest first */
        get: {
            parameters: {
                query?: {
                    /** @description 1 to 100 */
                    limit?: string;
                    cursor?: string;
                };
                header?: never;
                path: {
                    /** @description Lowercase UUID */
                    tenantId: string;
                };
                cookie?: never;
            };
            requestBody?: never;
            responses: {
                /** @description Default Response */
                200: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            items: {
                                /** @description Lowercase UUID */
                                id: string;
                                name: string;
                                /** @description Lowercase UUID */
                                workflowId: string;
                                workflowName: string;
                                version: number;
                                cron: string;
                                timeZone: string;
                                /** @description What to do about times that passed while no scheduler was running. FIRE_ONCE starts one run, for the latest of them. SKIP starts none. Defaults to FIRE_ONCE */
                                misfire: "FIRE_ONCE" | "SKIP";
                                /** @description What to do when the previous run of the schedule has not ended. SKIP starts no run for this time. ALLOW starts another. Defaults to SKIP */
                                overlap: "SKIP" | "ALLOW";
                                enabled: boolean;
                                nextFireAt: string | null;
                                /** @description Firings that wait because a limit refuses their run */
                                waiting: number;
                                lastRunId: string | null;
                                /** @description Changes with every edit. Also sent as the ETag */
                                revision: number;
                                /** @description UTC time in ISO 8601 with microseconds */
                                createdAt: string;
                                /** @description UTC time in ISO 8601 with microseconds */
                                updatedAt: string;
                            }[];
                            nextCursor: string | null;
                        };
                    };
                };
                /** @description Default Response */
                "4XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            type: string;
                            title: string;
                            status: number;
                            /** @description Stable and safe to branch on */
                            code: string;
                            requestId: string;
                            detail?: string;
                            problems?: {
                                code: string;
                                path: string;
                                message: string;
                            }[];
                        };
                    };
                };
                /** @description Default Response */
                "5XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            type: string;
                            title: string;
                            status: number;
                            /** @description Stable and safe to branch on */
                            code: string;
                            requestId: string;
                            detail?: string;
                            problems?: {
                                code: string;
                                path: string;
                                message: string;
                            }[];
                        };
                    };
                };
            };
        };
        put?: never;
        /** Create a schedule. It is enabled at once */
        post: {
            parameters: {
                query?: never;
                header?: never;
                path: {
                    /** @description Lowercase UUID */
                    tenantId: string;
                };
                cookie?: never;
            };
            requestBody: {
                content: {
                    "application/json": {
                        name: string;
                        /** @description Lowercase UUID */
                        workflowId: string;
                        /** @description Defaults to the latest now. Publishing another does not change the schedule */
                        version?: number;
                        /** @description Minute, hour, day of the month, month and day of the week, for example 30 9 * * mon-fri */
                        cron: string;
                        /** @description IANA name, for example Europe/Berlin. A local time that the clocks skip runs at the first moment after it. One that happens twice runs the first time only */
                        timeZone: string;
                        input?: {
                            [key: string]: unknown;
                        };
                        /** @description What to do about times that passed while no scheduler was running. FIRE_ONCE starts one run, for the latest of them. SKIP starts none. Defaults to FIRE_ONCE */
                        misfire?: "FIRE_ONCE" | "SKIP";
                        /** @description What to do when the previous run of the schedule has not ended. SKIP starts no run for this time. ALLOW starts another. Defaults to SKIP */
                        overlap?: "SKIP" | "ALLOW";
                    };
                };
            };
            responses: {
                /** @description Default Response */
                201: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            /** @description Lowercase UUID */
                            id: string;
                            name: string;
                            /** @description Lowercase UUID */
                            workflowId: string;
                            workflowName: string;
                            version: number;
                            cron: string;
                            timeZone: string;
                            /** @description What to do about times that passed while no scheduler was running. FIRE_ONCE starts one run, for the latest of them. SKIP starts none. Defaults to FIRE_ONCE */
                            misfire: "FIRE_ONCE" | "SKIP";
                            /** @description What to do when the previous run of the schedule has not ended. SKIP starts no run for this time. ALLOW starts another. Defaults to SKIP */
                            overlap: "SKIP" | "ALLOW";
                            enabled: boolean;
                            nextFireAt: string | null;
                            /** @description Firings that wait because a limit refuses their run */
                            waiting: number;
                            lastRunId: string | null;
                            /** @description Changes with every edit. Also sent as the ETag */
                            revision: number;
                            /** @description UTC time in ISO 8601 with microseconds */
                            createdAt: string;
                            /** @description UTC time in ISO 8601 with microseconds */
                            updatedAt: string;
                            input: {
                                [key: string]: unknown;
                            };
                        };
                    };
                };
                /** @description Default Response */
                "4XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            type: string;
                            title: string;
                            status: number;
                            /** @description Stable and safe to branch on */
                            code: string;
                            requestId: string;
                            detail?: string;
                            problems?: {
                                code: string;
                                path: string;
                                message: string;
                            }[];
                        };
                    };
                };
                /** @description Default Response */
                "5XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            type: string;
                            title: string;
                            status: number;
                            /** @description Stable and safe to branch on */
                            code: string;
                            requestId: string;
                            detail?: string;
                            problems?: {
                                code: string;
                                path: string;
                                message: string;
                            }[];
                        };
                    };
                };
            };
        };
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/tenants/{tenantId}/schedules/{scheduleId}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** Get a schedule */
        get: {
            parameters: {
                query?: never;
                header?: never;
                path: {
                    /** @description Lowercase UUID */
                    tenantId: string;
                    /** @description Lowercase UUID */
                    scheduleId: string;
                };
                cookie?: never;
            };
            requestBody?: never;
            responses: {
                /** @description Default Response */
                200: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            /** @description Lowercase UUID */
                            id: string;
                            name: string;
                            /** @description Lowercase UUID */
                            workflowId: string;
                            workflowName: string;
                            version: number;
                            cron: string;
                            timeZone: string;
                            /** @description What to do about times that passed while no scheduler was running. FIRE_ONCE starts one run, for the latest of them. SKIP starts none. Defaults to FIRE_ONCE */
                            misfire: "FIRE_ONCE" | "SKIP";
                            /** @description What to do when the previous run of the schedule has not ended. SKIP starts no run for this time. ALLOW starts another. Defaults to SKIP */
                            overlap: "SKIP" | "ALLOW";
                            enabled: boolean;
                            nextFireAt: string | null;
                            /** @description Firings that wait because a limit refuses their run */
                            waiting: number;
                            lastRunId: string | null;
                            /** @description Changes with every edit. Also sent as the ETag */
                            revision: number;
                            /** @description UTC time in ISO 8601 with microseconds */
                            createdAt: string;
                            /** @description UTC time in ISO 8601 with microseconds */
                            updatedAt: string;
                            input: {
                                [key: string]: unknown;
                            };
                        };
                    };
                };
                /** @description Default Response */
                "4XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            type: string;
                            title: string;
                            status: number;
                            /** @description Stable and safe to branch on */
                            code: string;
                            requestId: string;
                            detail?: string;
                            problems?: {
                                code: string;
                                path: string;
                                message: string;
                            }[];
                        };
                    };
                };
                /** @description Default Response */
                "5XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            type: string;
                            title: string;
                            status: number;
                            /** @description Stable and safe to branch on */
                            code: string;
                            requestId: string;
                            detail?: string;
                            problems?: {
                                code: string;
                                path: string;
                                message: string;
                            }[];
                        };
                    };
                };
            };
        };
        /** Replace a schedule. Answers 412 if someone else changed it first */
        put: {
            parameters: {
                query?: never;
                header?: {
                    /** @description Required. The ETag that you last read */
                    "if-match"?: string;
                };
                path: {
                    /** @description Lowercase UUID */
                    tenantId: string;
                    /** @description Lowercase UUID */
                    scheduleId: string;
                };
                cookie?: never;
            };
            requestBody: {
                content: {
                    "application/json": {
                        name: string;
                        /** @description Lowercase UUID */
                        workflowId: string;
                        /** @description Defaults to the latest now. Publishing another does not change the schedule */
                        version?: number;
                        /** @description Minute, hour, day of the month, month and day of the week, for example 30 9 * * mon-fri */
                        cron: string;
                        /** @description IANA name, for example Europe/Berlin. A local time that the clocks skip runs at the first moment after it. One that happens twice runs the first time only */
                        timeZone: string;
                        input?: {
                            [key: string]: unknown;
                        };
                        /** @description What to do about times that passed while no scheduler was running. FIRE_ONCE starts one run, for the latest of them. SKIP starts none. Defaults to FIRE_ONCE */
                        misfire?: "FIRE_ONCE" | "SKIP";
                        /** @description What to do when the previous run of the schedule has not ended. SKIP starts no run for this time. ALLOW starts another. Defaults to SKIP */
                        overlap?: "SKIP" | "ALLOW";
                    };
                };
            };
            responses: {
                /** @description Default Response */
                200: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            /** @description Lowercase UUID */
                            id: string;
                            name: string;
                            /** @description Lowercase UUID */
                            workflowId: string;
                            workflowName: string;
                            version: number;
                            cron: string;
                            timeZone: string;
                            /** @description What to do about times that passed while no scheduler was running. FIRE_ONCE starts one run, for the latest of them. SKIP starts none. Defaults to FIRE_ONCE */
                            misfire: "FIRE_ONCE" | "SKIP";
                            /** @description What to do when the previous run of the schedule has not ended. SKIP starts no run for this time. ALLOW starts another. Defaults to SKIP */
                            overlap: "SKIP" | "ALLOW";
                            enabled: boolean;
                            nextFireAt: string | null;
                            /** @description Firings that wait because a limit refuses their run */
                            waiting: number;
                            lastRunId: string | null;
                            /** @description Changes with every edit. Also sent as the ETag */
                            revision: number;
                            /** @description UTC time in ISO 8601 with microseconds */
                            createdAt: string;
                            /** @description UTC time in ISO 8601 with microseconds */
                            updatedAt: string;
                            input: {
                                [key: string]: unknown;
                            };
                        };
                    };
                };
                /** @description Default Response */
                "4XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            type: string;
                            title: string;
                            status: number;
                            /** @description Stable and safe to branch on */
                            code: string;
                            requestId: string;
                            detail?: string;
                            problems?: {
                                code: string;
                                path: string;
                                message: string;
                            }[];
                        };
                    };
                };
                /** @description Default Response */
                "5XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            type: string;
                            title: string;
                            status: number;
                            /** @description Stable and safe to branch on */
                            code: string;
                            requestId: string;
                            detail?: string;
                            problems?: {
                                code: string;
                                path: string;
                                message: string;
                            }[];
                        };
                    };
                };
            };
        };
        post?: never;
        /** Delete a schedule and the list of its firings. Its runs stay */
        delete: {
            parameters: {
                query?: never;
                header?: never;
                path: {
                    /** @description Lowercase UUID */
                    tenantId: string;
                    /** @description Lowercase UUID */
                    scheduleId: string;
                };
                cookie?: never;
            };
            requestBody?: never;
            responses: {
                /** @description Default Response */
                204: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content?: never;
                };
                /** @description Default Response */
                "4XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            type: string;
                            title: string;
                            status: number;
                            /** @description Stable and safe to branch on */
                            code: string;
                            requestId: string;
                            detail?: string;
                            problems?: {
                                code: string;
                                path: string;
                                message: string;
                            }[];
                        };
                    };
                };
                /** @description Default Response */
                "5XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            type: string;
                            title: string;
                            status: number;
                            /** @description Stable and safe to branch on */
                            code: string;
                            requestId: string;
                            detail?: string;
                            problems?: {
                                code: string;
                                path: string;
                                message: string;
                            }[];
                        };
                    };
                };
            };
        };
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/tenants/{tenantId}/schedules/{scheduleId}/enable": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /** Enable a schedule. Times that passed meanwhile are not run */
        post: {
            parameters: {
                query?: never;
                header?: never;
                path: {
                    /** @description Lowercase UUID */
                    tenantId: string;
                    /** @description Lowercase UUID */
                    scheduleId: string;
                };
                cookie?: never;
            };
            requestBody: {
                content: {
                    "application/json": Record<string, never>;
                };
            };
            responses: {
                /** @description Default Response */
                200: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            /** @description Lowercase UUID */
                            id: string;
                            name: string;
                            /** @description Lowercase UUID */
                            workflowId: string;
                            workflowName: string;
                            version: number;
                            cron: string;
                            timeZone: string;
                            /** @description What to do about times that passed while no scheduler was running. FIRE_ONCE starts one run, for the latest of them. SKIP starts none. Defaults to FIRE_ONCE */
                            misfire: "FIRE_ONCE" | "SKIP";
                            /** @description What to do when the previous run of the schedule has not ended. SKIP starts no run for this time. ALLOW starts another. Defaults to SKIP */
                            overlap: "SKIP" | "ALLOW";
                            enabled: boolean;
                            nextFireAt: string | null;
                            /** @description Firings that wait because a limit refuses their run */
                            waiting: number;
                            lastRunId: string | null;
                            /** @description Changes with every edit. Also sent as the ETag */
                            revision: number;
                            /** @description UTC time in ISO 8601 with microseconds */
                            createdAt: string;
                            /** @description UTC time in ISO 8601 with microseconds */
                            updatedAt: string;
                            input: {
                                [key: string]: unknown;
                            };
                        };
                    };
                };
                /** @description Default Response */
                "4XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            type: string;
                            title: string;
                            status: number;
                            /** @description Stable and safe to branch on */
                            code: string;
                            requestId: string;
                            detail?: string;
                            problems?: {
                                code: string;
                                path: string;
                                message: string;
                            }[];
                        };
                    };
                };
                /** @description Default Response */
                "5XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            type: string;
                            title: string;
                            status: number;
                            /** @description Stable and safe to branch on */
                            code: string;
                            requestId: string;
                            detail?: string;
                            problems?: {
                                code: string;
                                path: string;
                                message: string;
                            }[];
                        };
                    };
                };
            };
        };
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/tenants/{tenantId}/schedules/{scheduleId}/disable": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /** Disable a schedule. Runs that have started go on */
        post: {
            parameters: {
                query?: never;
                header?: never;
                path: {
                    /** @description Lowercase UUID */
                    tenantId: string;
                    /** @description Lowercase UUID */
                    scheduleId: string;
                };
                cookie?: never;
            };
            requestBody: {
                content: {
                    "application/json": Record<string, never>;
                };
            };
            responses: {
                /** @description Default Response */
                200: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            /** @description Lowercase UUID */
                            id: string;
                            name: string;
                            /** @description Lowercase UUID */
                            workflowId: string;
                            workflowName: string;
                            version: number;
                            cron: string;
                            timeZone: string;
                            /** @description What to do about times that passed while no scheduler was running. FIRE_ONCE starts one run, for the latest of them. SKIP starts none. Defaults to FIRE_ONCE */
                            misfire: "FIRE_ONCE" | "SKIP";
                            /** @description What to do when the previous run of the schedule has not ended. SKIP starts no run for this time. ALLOW starts another. Defaults to SKIP */
                            overlap: "SKIP" | "ALLOW";
                            enabled: boolean;
                            nextFireAt: string | null;
                            /** @description Firings that wait because a limit refuses their run */
                            waiting: number;
                            lastRunId: string | null;
                            /** @description Changes with every edit. Also sent as the ETag */
                            revision: number;
                            /** @description UTC time in ISO 8601 with microseconds */
                            createdAt: string;
                            /** @description UTC time in ISO 8601 with microseconds */
                            updatedAt: string;
                            input: {
                                [key: string]: unknown;
                            };
                        };
                    };
                };
                /** @description Default Response */
                "4XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            type: string;
                            title: string;
                            status: number;
                            /** @description Stable and safe to branch on */
                            code: string;
                            requestId: string;
                            detail?: string;
                            problems?: {
                                code: string;
                                path: string;
                                message: string;
                            }[];
                        };
                    };
                };
                /** @description Default Response */
                "5XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            type: string;
                            title: string;
                            status: number;
                            /** @description Stable and safe to branch on */
                            code: string;
                            requestId: string;
                            detail?: string;
                            problems?: {
                                code: string;
                                path: string;
                                message: string;
                            }[];
                        };
                    };
                };
            };
        };
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/tenants/{tenantId}/schedules/{scheduleId}/firings": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** What happened at each time of a schedule, the latest first */
        get: {
            parameters: {
                query?: {
                    /** @description 1 to 100 */
                    limit?: string;
                    cursor?: string;
                };
                header?: never;
                path: {
                    /** @description Lowercase UUID */
                    tenantId: string;
                    /** @description Lowercase UUID */
                    scheduleId: string;
                };
                cookie?: never;
            };
            requestBody?: never;
            responses: {
                /** @description Default Response */
                200: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            items: {
                                /** @description UTC time in ISO 8601 with microseconds */
                                scheduledAt: string;
                                /** @description PENDING, STARTED or SKIPPED */
                                status: string;
                                reason: string | null;
                                runId: string | null;
                                missedSince: string | null;
                                /** @description UTC time in ISO 8601 with microseconds */
                                createdAt: string;
                            }[];
                            nextCursor: string | null;
                        };
                    };
                };
                /** @description Default Response */
                "4XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            type: string;
                            title: string;
                            status: number;
                            /** @description Stable and safe to branch on */
                            code: string;
                            requestId: string;
                            detail?: string;
                            problems?: {
                                code: string;
                                path: string;
                                message: string;
                            }[];
                        };
                    };
                };
                /** @description Default Response */
                "5XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            type: string;
                            title: string;
                            status: number;
                            /** @description Stable and safe to branch on */
                            code: string;
                            requestId: string;
                            detail?: string;
                            problems?: {
                                code: string;
                                path: string;
                                message: string;
                            }[];
                        };
                    };
                };
            };
        };
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
}
export type webhooks = Record<string, never>;
export interface components {
    schemas: never;
    responses: never;
    parameters: never;
    requestBodies: never;
    headers: never;
    pathItems: never;
}
export type $defs = Record<string, never>;
export type operations = Record<string, never>;
