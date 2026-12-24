export const moduleConfig = {
  "manifestVersion": 1,
  "version": "1.0.0",
  "provides": {
    "conversations": "1.0.0",
    "channels": "1.0.0"
  },
  "requires": {
    "kernel.lifecycle": "^1.1.0",
    "web.pages": "^1.1.0"
  },
  "optional": {
    "mind.memory": "^1.0.0",
    "notify.delivery": "^1.0.0"
  },
  "name": "chat",
  "description": "Chat：独立中文对话工作台，私有会话、草稿、图片、工具选择及可核对的执行恢复。",
  "entry": "index.ts",
  "keepAlive": true,
  "activated": true,
  "register": true,
  "registrationKeys": {
    "web.page-set": [
      "main"
    ]
  },
  "content": true,
  "data": {
    "schema": 2,
    "migrate": "migrate.ts"
  },
  "effects": [],
  "uses": [
    "*",
    "web.page-set",
    "mind.updates",
    "notify.send"
  ],
  "tests": [
    "test.ts"
  ],
  "tools": [
    {
      "name": "file-transfer",
      "contract": "conversations",
      "description": "Grant Web one authenticated upload or download for an application file reference.",
      "visibility": [
        "modules"
      ],
      "agentCallable": false,
      "agentTool": false,
      "idempotent": true,
      "readOnly": true,
      "parameters": {
        "type": "object",
        "properties": {
          "action": {
            "type": "string",
            "enum": [
              "read",
              "write"
            ]
          },
          "ref": {
            "type": "string"
          },
          "name": {
            "type": "string"
          },
          "mime": {
            "type": "string"
          }
        },
        "required": [
          "action",
          "ref"
        ]
      },
      "output": {
        "type": "object",
        "properties": {
          "port": {
            "type": "integer"
          },
          "token": {
            "type": "string"
          }
        },
        "required": [
          "port",
          "token"
        ],
        "additionalProperties": false
      }
    },
    {
      "name": "agent-hook-scope",
      "contract": "conversations",
      "description": "Resolve the current scope of a submitted turn for the kernel's Provider callback.",
      "visibility": [
        "kernel"
      ],
      "readOnly": true,
      "retainInput": false,
      "parameters": {
        "type": "object",
        "properties": {
          "conversationId": {
            "type": "string"
          },
          "messageId": {
            "type": "string"
          },
          "channelModuleId": {
            "type": "string"
          },
          "admission": {
            "type": "string"
          }
        },
        "required": [
          "conversationId",
          "messageId"
        ]
      },
      "output": {
        "type": "object",
        "properties": {
          "channelModuleId": {
            "type": "string"
          },
          "contextModuleId": {
            "type": "string"
          },
          "epoch": {
            "type": "string"
          },
          "scopeRevision": {
            "type": "integer"
          }
        },
        "additionalProperties": false
      }
    },
    {
      "name": "channel-quote",
      "contract": "channels",
      "description": "Verify the exact reference of the current Run for its source channel.",
      "visibility": [
        "modules"
      ],
      "agentTool": false,
      "agentCallable": false,
      "readOnly": true,
      "retainInput": false,
      "parameters": {
        "type": "object",
        "properties": {
          "runId": {
            "type": "string"
          },
          "quoteRef": {
            "type": "string"
          }
        },
        "required": [
          "runId",
          "quoteRef"
        ]
      },
      "output": {
        "anyOf": [
          {
            "type": "null"
          },
          {
            "type": "object",
            "properties": {
              "conversationId": {
                "type": "string"
              },
              "requestId": {
                "type": "string"
              }
            },
            "required": [
              "conversationId",
              "requestId"
            ],
            "additionalProperties": false
          }
        ]
      }
    },
    {
      "name": "channel-open",
      "contract": "channels",
      "agentTool": false,
      "description": "Open a conversation owned by the calling application.",
      "visibility": [
        "modules"
      ],
      "idempotent": true,
      "parameters": {
        "type": "object",
        "properties": {
          "requestKey": {
            "type": "string"
          }
        },
        "required": [
          "requestKey"
        ]
      },
      "output": {
        "type": "object",
        "properties": {
          "id": {
            "type": "string"
          }
        },
        "required": [
          "id"
        ],
        "additionalProperties": false
      }
    },
    {
      "name": "channel-send",
      "contract": "channels",
      "agentTool": false,
      "retainInput": false,
      "description": "Submit a message to a conversation opened by the calling application.",
      "visibility": [
        "modules"
      ],
      "idempotent": true,
      "parameters": {
        "type": "object",
        "properties": {
          "id": {
            "type": "string"
          },
          "requestId": {
            "type": "string"
          },
          "text": {
            "type": "string"
          },
          "quote": {
            "type": "string"
          },
          "quoteRef": {
            "type": "string"
          },
          "images": {
            "type": "array",
            "items": {
              "type": "object",
              "properties": {
                "name": {
                  "type": "string"
                },
                "mime": {
                  "enum": [
                    "image/png",
                    "image/jpeg",
                    "image/gif",
                    "image/webp"
                  ],
                  "type": "string"
                },
                "base64": {
                  "type": "string"
                }
              },
              "required": [
                "name",
                "mime",
                "base64"
              ],
              "additionalProperties": false
            }
          }
        },
        "required": [
          "id",
          "requestId",
          "text"
        ]
      },
      "output": {
        "anyOf": [
          {
            "type": "null"
          },
          {
            "type": "object",
            "properties": {
              "accepted": {
                "const": true
              }
            },
            "required": [
              "accepted"
            ],
            "additionalProperties": false
          }
        ]
      }
    },
    {
      "name": "channel-origin",
      "contract": "channels",
      "agentTool": false,
      "description": "Return the original channel for a conversation currently shared with Mind.",
      "visibility": [
        "modules"
      ],
      "readOnly": true,
      "parameters": {
        "type": "object",
        "properties": {
          "id": {
            "type": "string"
          }
        },
        "required": [
          "id"
        ]
      },
      "output": {
        "type": "object",
        "properties": {
          "json": {
            "type": "string"
          }
        },
        "required": [
          "json"
        ],
        "additionalProperties": false
      }
    },
    {
      "name": "channel-record-notice",
      "contract": "channels",
      "agentTool": false,
      "description": "Record one accepted delivery in the calling application's conversation, identified by its external delivery receipt.",
      "visibility": [
        "modules"
      ],
      "idempotent": true,
      "retainInput": false,
      "parameters": {
        "type": "object",
        "properties": {
          "id": {
            "type": "string"
          },
          "requestId": {
            "type": "string"
          },
          "text": {
            "type": "string"
          },
          "userReply": {
            "type": "boolean"
          },
          "pursuitId": {
            "type": "string"
          }
        },
        "required": [
          "id",
          "requestId",
          "text"
        ]
      },
      "output": {
        "anyOf": [
          {
            "type": "null"
          },
          {
            "type": "object",
            "properties": {
              "id": {
                "type": "string"
              },
              "at": {
                "type": "string"
              }
            },
            "required": [
              "id",
              "at"
            ],
            "additionalProperties": false
          }
        ]
      }
    },
    {
      "name": "channel-status",
      "contract": "channels",
      "agentTool": false,
      "readOnly": true,
      "description": "Reconcile and read the outcome of one request in the calling application’s conversation.",
      "visibility": [
        "modules"
      ],
      "idempotent": true,
      "parameters": {
        "type": "object",
        "properties": {
          "id": {
            "type": "string"
          },
          "requestId": {
            "type": "string"
          }
        },
        "required": [
          "id",
          "requestId"
        ]
      },
      "output": {
        "anyOf": [
          {
            "type": "null"
          },
          {
            "type": "object",
            "properties": {
              "found": {
                "type": "boolean"
              },
              "commandState": {
                "type": "string"
              },
              "execution": {
                "anyOf": [
                  {
                    "type": "null"
                  },
                  {
                    "type": "object",
                    "properties": {
                      "runId": {
                        "type": "string"
                      },
                      "state": {
                        "type": [
                          "string",
                          "null"
                        ]
                      },
                      "active": {
                        "type": [
                          "boolean",
                          "null"
                        ]
                      },
                      "terminalConfirmed": {
                        "type": "boolean"
                      },
                      "streamPending": {
                        "type": "boolean"
                      }
                    },
                    "required": [
                      "runId",
                      "state",
                      "active",
                      "terminalConfirmed",
                      "streamPending"
                    ],
                    "additionalProperties": false
                  }
                ]
              },
              "supplemental": {
                "type": "boolean"
              },
              "replyGenerated": {
                "type": "boolean"
              },
              "reply": {
                "anyOf": [
                  {
                    "type": "null"
                  },
                  {
                    "type": "object",
                    "properties": {
                      "id": {
                        "type": "string"
                      },
                      "text": {
                        "type": "string"
                      }
                    },
                    "required": [
                      "id",
                      "text"
                    ],
                    "additionalProperties": false
                  }
                ]
              }
            },
            "required": [
              "found"
            ],
            "additionalProperties": false
          }
        ]
      }
    },
    {
      "name": "catalog",
      "agentTool": false,
      "readOnly": true,
      "description": "发现真实 Provider 配置与按应用分组的工具",
      "visibility": [
        "owner"
      ],
      "idempotent": true,
      "parameters": {
        "type": "object",
        "properties": {
          "deferModels": {
            "type": "boolean"
          },
          "modelsFor": {
            "type": "string"
          },
          "path": {
            "type": "string"
          },
          "providerHash": {
            "type": "string"
          }
        },
        "required": []
      },
      "output": {
        "type": "object",
        "properties": {
          "json": {
            "type": "string"
          }
        },
        "required": [
          "json"
        ],
        "additionalProperties": false
      }
    },
    {
      "name": "list",
      "readOnly": true,
      "description": "查询 Chat 会话历史。无参数时返回原会话列表，置顶优先。指定任意参数时返回有界分页，可组合检索标题、已存用户和助手文本，按会话状态、未读、归档、时间、项目和提供方筛选。分页使用原查询与 nextCursor。",
      "visibility": [
        "owner"
      ],
      "idempotent": true,
      "parameters": {
        "type": "object",
        "properties": {
          "query": {
            "type": "string",
            "description": "1 至 300 字符，大小写不敏感的子串，支持中文；不查草稿、活动回复和工具轨迹"
          },
          "attention": {
            "type": "boolean",
            "description": "会话待答、队列暂停或回执待核对，按会话去重"
          },
          "statuses": {
            "type": "array",
            "items": {
              "type": "string",
              "enum": [
                "running",
                "waiting",
                "error",
                "idle"
              ]
            },
            "description": "1 至 4 个不重复状态，匹配任一状态；与其他筛选条件取交集"
          },
          "unread": {
            "type": "boolean"
          },
          "archived": {
            "type": "boolean"
          },
          "projectId": {
            "type": "string",
            "description": "1 至 128 字符的项目 ID"
          },
          "providerId": {
            "type": "string",
            "description": "会话已保存设置中的提供方 ID，1 至 128 字符"
          },
          "updatedFrom": {
            "type": "string",
            "description": "更新时间下限（含），带时区的 ISO 8601 时间"
          },
          "updatedTo": {
            "type": "string",
            "description": "更新时间上限（含），带时区的 ISO 8601 时间"
          },
          "completedFrom": {
            "type": "string",
            "description": "最后一个有文字的归档回复时间下限（含），带时区的 ISO 8601 时间"
          },
          "completedTo": {
            "type": "string",
            "description": "最后一个有文字的归档回复时间上限（含），带时区的 ISO 8601 时间"
          },
          "sortBy": {
            "type": "string",
            "enum": [
              "updatedAt",
              "lastCompletedReplyAt"
            ],
            "description": "默认 updatedAt"
          },
          "direction": {
            "type": "string",
            "enum": [
              "asc",
              "desc"
            ],
            "description": "默认 desc；同时间按会话 ID 升序，缺时间的项始终在末尾"
          },
          "limit": {
            "type": "integer",
            "minimum": 1,
            "maximum": 100,
            "description": "默认 25"
          },
          "cursor": {
            "type": "string",
            "description": "上一页 nextCursor，筛选和排序保持一致"
          }
        },
        "required": []
      },
      "output": {
        "type": "object",
        "properties": {
          "json": {
            "type": "string"
          }
        },
        "required": [
          "json"
        ],
        "additionalProperties": false
      }
    },
    {
      "name": "locate-question",
      "agentTool": false,
      "agentCallable": false,
      "readOnly": true,
      "visibility": [
        "owner"
      ],
      "description": "按运行和问题标识只读定位待处理请求",
      "parameters": {
        "type": "object",
        "properties": {
          "runId": {
            "type": "string"
          },
          "questionId": {
            "type": "string"
          }
        },
        "required": [
          "runId"
        ]
      },
      "output": {
        "type": "object",
        "properties": {
          "json": {
            "type": "string"
          }
        },
        "required": [
          "json"
        ],
        "additionalProperties": false
      }
    },
    {
      "name": "mark-read",
      "agentTool": false,
      "description": "将会话的未读进度推进到指定的已归档助手回复，由 Web 在用户看到实际输出时调用。",
      "visibility": [
        "owner"
      ],
      "idempotent": true,
      "parameters": {
        "type": "object",
        "properties": {
          "id": {
            "type": "string"
          },
          "replyId": {
            "type": "string",
            "description": "chat.read 返回的归档回复 ID"
          }
        },
        "required": [
          "id",
          "replyId"
        ]
      },
      "output": {
        "type": "object",
        "properties": {
          "json": {
            "type": "string"
          }
        },
        "required": [
          "json"
        ],
        "additionalProperties": false
      }
    },
    {
      "name": "workspace",
      "description": "在对话绑定的节点和目录检查文件名或 Git 差异。",
      "visibility": [
        "owner"
      ],
      "agentTool": false,
      "agentCallable": false,
      "readOnly": true,
      "idempotent": true,
      "parameters": {
        "type": "object",
        "properties": {
          "id": {
            "type": "string"
          },
          "providerId": {
            "type": "string"
          },
          "path": {
            "type": "string"
          },
          "hostId": {
            "type": "string"
          },
          "locality": {
            "type": "string",
            "enum": [
              "local",
              "remote"
            ]
          },
          "action": {
            "type": "string",
            "enum": [
              "review",
              "list"
            ]
          },
          "relative": {
            "type": "string"
          }
        },
        "required": [
          "id",
          "action"
        ]
      },
      "output": {
        "type": "object",
        "properties": {
          "json": {
            "type": "string"
          }
        },
        "required": [
          "json"
        ],
        "additionalProperties": false
      }
    },
    {
      "name": "worktree",
      "description": "从确认的提交创建独立工作树和空白会话。",
      "visibility": [
        "owner"
      ],
      "agentTool": false,
      "agentCallable": false,
      "idempotent": true,
      "parameters": {
        "type": "object",
        "properties": {
          "id": {
            "type": "string"
          },
          "providerId": {
            "type": "string"
          },
          "path": {
            "type": "string"
          },
          "hostId": {
            "type": "string"
          },
          "locality": {
            "type": "string",
            "enum": [
              "local",
              "remote"
            ]
          },
          "base": {
            "type": "string"
          },
          "binding": {
            "type": "string"
          },
          "confirmed": {
            "type": "boolean"
          },
          "requestKey": {
            "type": "string"
          }
        },
        "required": [
          "id",
          "base",
          "binding",
          "confirmed",
          "requestKey"
        ]
      },
      "output": {
        "type": "object",
        "properties": {
          "json": {
            "type": "string"
          }
        },
        "required": [
          "json"
        ],
        "additionalProperties": false
      }
    },
    {
      "name": "browse-directories",
      "agentTool": false,
      "description": "浏览所选执行节点上的目录",
      "visibility": [
        "owner"
      ],
      "readOnly": true,
      "idempotent": true,
      "parameters": {
        "type": "object",
        "properties": {
          "providerId": {
            "type": "string"
          },
          "path": {
            "type": "string"
          },
          "includeHidden": {
            "type": "boolean"
          }
        },
        "required": [
          "providerId"
        ]
      },
      "output": {
        "type": "object",
        "properties": {
          "json": {
            "type": "string"
          }
        },
        "required": [
          "json"
        ],
        "additionalProperties": false
      }
    },
    {
      "name": "project",
      "agentTool": false,
      "description": "管理 Chat 项目",
      "visibility": [
        "owner"
      ],
      "idempotent": true,
      "parameters": {
        "type": "object",
        "properties": {
          "action": {
            "type": "string",
            "enum": [
              "list",
              "create",
              "update",
              "remove"
            ]
          },
          "id": {
            "type": "string"
          },
          "providerId": {
            "type": "string"
          },
          "path": {
            "type": "string"
          },
          "name": {
            "type": "string"
          },
          "pinned": {
            "type": "boolean"
          },
          "archived": {
            "type": "boolean"
          },
          "allowDelegation": {
            "type": "boolean"
          },
          "conversationId": {
            "type": "string"
          },
          "archiveConversations": {
            "type": "boolean"
          },
          "confirmed": {
            "type": "boolean"
          },
          "defaults": {
            "type": "object",
            "properties": {
              "providerId": {
                "type": "string"
              },
              "model": {
                "type": "string"
              },
              "thinking": {
                "anyOf": [
                  {
                    "type": "string"
                  },
                  {
                    "type": "null"
                  }
                ]
              },
              "tools": {
                "type": "array",
                "items": {
                  "type": "string"
                }
              }
            },
            "required": [],
            "additionalProperties": false
          }
        },
        "required": [
          "action"
        ]
      },
      "output": {
        "type": "object",
        "properties": {
          "json": {
            "type": "string"
          }
        },
        "required": [
          "json"
        ],
        "additionalProperties": false
      }
    },
    {
      "name": "create",
      "agentTool": false,
      "agentCallable": false,
      "description": "以持久requestKey幂等新建会话，重试返回同一会话；默认全部可委派工具启用，emptyTools显式关闭后手动选择",
      "visibility": [
        "owner"
      ],
      "idempotent": true,
      "parameters": {
        "type": "object",
        "properties": {
          "requestKey": {
            "type": "string",
            "description": "稳定的新建请求key，1至128字符；未知结果重试必须复用"
          },
          "projectId": {
            "type": "string"
          },
          "providerId": {
            "type": "string"
          },
          "workspace": {
            "type": "object",
            "properties": {
              "path": {
                "type": "string"
              }
            },
            "required": [
              "path"
            ],
            "additionalProperties": false
          },
          "model": {
            "type": "string"
          },
          "thinking": {
            "type": "string"
          },
          "emptyTools": {
            "type": "boolean"
          }
        },
        "required": [
          "requestKey"
        ]
      },
      "output": {
        "type": "object",
        "properties": {
          "json": {
            "type": "string"
          }
        },
        "required": [
          "json"
        ],
        "additionalProperties": false
      }
    },
    {
      "name": "read",
      "readOnly": true,
      "description": "默认最近 50 条；beforeSeq 向前、afterSeq 向后分页，window.first 为首序号，total 为消息数；detailSeq 和 offset 分段读取大消息。observe=true 仅观测，不恢复待执行命令",
      "visibility": [
        "owner"
      ],
      "idempotent": true,
      "parameters": {
        "type": "object",
        "properties": {
          "id": {
            "type": "string"
          },
          "cached": {
            "type": "boolean"
          },
          "sinceGeneration": {
            "type": "integer",
            "minimum": 0
          },
          "beforeSeq": {
            "type": "integer",
            "minimum": 1
          },
          "afterSeq": {
            "type": "integer",
            "minimum": 0
          },
          "limit": {
            "type": "integer",
            "minimum": 1,
            "maximum": 100
          },
          "known": {
            "type": "string"
          },
          "detailSeq": {
            "type": "integer",
            "minimum": 1
          },
          "offset": {
            "type": "integer",
            "minimum": 0
          },
          "observe": {
            "type": "boolean"
          }
        },
        "required": [
          "id"
        ]
      },
      "output": {
        "type": "object",
        "properties": {
          "json": {
            "type": "string"
          }
        },
        "required": [
          "json"
        ],
        "additionalProperties": false
      }
    },
    {
      "name": "draft",
      "agentTool": false,
      "description": "保存每会话草稿和下一轮配置（版本冲突拒绝覆盖）",
      "visibility": [
        "owner"
      ],
      "idempotent": true,
      "parameters": {
        "type": "object",
        "properties": {
          "receiptOnly": {
            "type": "boolean",
            "description": "仅返回会话 ID、草稿版本和自动工具选择状态，消息窗口通过 read 读取。"
          },
          "id": {
            "type": "string"
          },
          "patch": {
            "type": "string"
          },
          "revision": {
            "type": "number",
            "description": "minimum: 0; integer revision"
          }
        },
        "required": [
          "id",
          "patch",
          "revision"
        ]
      },
      "output": {
        "type": "object",
        "properties": {
          "json": {
            "type": "string"
          }
        },
        "required": [
          "json"
        ],
        "additionalProperties": false
      }
    },
    {
      "name": "edit",
      "agentTool": false,
      "description": "重命名、置顶、归档或明确重置 Chat 会话执行上下文",
      "visibility": [
        "owner"
      ],
      "idempotent": true,
      "parameters": {
        "type": "object",
        "properties": {
          "id": {
            "type": "string"
          },
          "patch": {
            "type": "string"
          }
        },
        "required": [
          "id",
          "patch"
        ]
      },
      "output": {
        "type": "object",
        "properties": {
          "json": {
            "type": "string"
          }
        },
        "required": [
          "json"
        ],
        "additionalProperties": false
      }
    },
    {
      "name": "delete",
      "agentTool": false,
      "description": "确认后删除此 Chat 会话和此会话附件",
      "visibility": [
        "owner"
      ],
      "idempotent": false,
      "parameters": {
        "type": "object",
        "properties": {
          "id": {
            "type": "string"
          },
          "confirmed": {
            "type": "boolean"
          }
        },
        "required": [
          "id",
          "confirmed"
        ]
      },
      "output": {
        "type": "object",
        "properties": {
          "json": {
            "type": "string"
          }
        },
        "required": [
          "json"
        ],
        "additionalProperties": false
      }
    },
    {
      "name": "upload",
      "agentTool": false,
      "description": "上传 Chat 所有的 PNG/JPEG/GIF/WebP 图片，单张2MiB最多10张；不解析 PDF",
      "visibility": [
        "owner"
      ],
      "idempotent": false,
      "parameters": {
        "type": "object",
        "properties": {
          "id": {
            "type": "string"
          },
          "name": {
            "type": "string"
          },
          "mime": {
            "type": "string"
          },
          "base64": {
            "type": "string"
          }
        },
        "required": [
          "id",
          "name",
          "mime",
          "base64"
        ]
      },
      "output": {
        "type": "object",
        "properties": {
          "json": {
            "type": "string"
          }
        },
        "required": [
          "json"
        ],
        "additionalProperties": false
      }
    },
    {
      "name": "detach",
      "agentTool": false,
      "description": "移除此会话待发送图片",
      "visibility": [
        "owner"
      ],
      "idempotent": false,
      "parameters": {
        "type": "object",
        "properties": {
          "id": {
            "type": "string"
          },
          "attachmentId": {
            "type": "string"
          }
        },
        "required": [
          "id",
          "attachmentId"
        ]
      },
      "output": {
        "type": "object",
        "properties": {
          "json": {
            "type": "string"
          }
        },
        "required": [
          "json"
        ],
        "additionalProperties": false
      }
    },
    {
      "name": "attachment-content",
      "agentTool": false,
      "description": "Read a raster image belonging to the selected Chat conversation.",
      "visibility": [
        "owner"
      ],
      "readOnly": true,
      "parameters": {
        "type": "object",
        "properties": {
          "ref": {
            "type": "string"
          }
        },
        "required": [
          "ref"
        ]
      },
      "output": {
        "type": "object",
        "properties": {
          "mime": {
            "type": "string"
          },
          "base64": {
            "type": "string"
          }
        },
        "required": [
          "mime",
          "base64"
        ]
      }
    },
    {
      "name": "execute",
      "agentTool": false,
      "agentCallable": false,
      "description": "按稳定调用 key 发送、排队、补充、回答、停止或撤销工具允许；不确定结果先核对原请求",
      "visibility": [
        "owner"
      ],
      "idempotent": true,
      "parameters": {
        "type": "object",
        "properties": {
          "receiptOnly": {
            "type": "boolean",
            "description": "仅返回会话 ID 和本次操作回执，消息窗口通过 read 读取。"
          },
          "id": {
            "type": "string"
          },
          "key": {
            "type": "string"
          },
          "kind": {
            "type": "string",
            "enum": [
              "send",
              "queue",
              "message",
              "answer",
              "stop",
              "revoke-tool-allowances"
            ]
          },
          "input": {
            "anyOf": [
              {
                "type": "object",
                "description": "Operation fields. Use {text} for message, {questionId, answer} for answer, {contextId} for revoke-tool-allowances, and {} for stop or send from the saved draft.",
                "properties": {},
                "additionalProperties": true
              },
              {
                "type": "string",
                "description": "Previously serialized input for replaying an existing request."
              }
            ]
          }
        },
        "required": [
          "id",
          "key",
          "kind",
          "input"
        ]
      },
      "output": {
        "type": "object",
        "properties": {
          "json": {
            "type": "string"
          }
        },
        "required": [
          "json"
        ],
        "additionalProperties": false
      }
    },
    {
      "name": "delegate",
      "description": "从当前 Chat 父任务启动受限的后台子代理。wait=true 有界等待，遇到审批或等待时限即返回句柄。",
      "visibility": [
        "owner"
      ],
      "agentTool": true,
      "agentCallable": true,
      "idempotent": true,
      "retainInput": false,
      "parameters": {
        "type": "object",
        "properties": {
          "prompt": {
            "type": "string",
            "description": "任务指令，最多 200000 字符。"
          },
          "role": {
            "type": "string",
            "description": "角色或任务标题，最多 120 字符。"
          },
          "batchId": {
            "type": "string",
            "description": "同一组并行任务共用的标识，最多 128 字符。"
          },
          "projectId": {
            "type": "string",
            "description": "选择用户允许委派的项目。"
          },
          "directory": {
            "type": "string",
            "description": "获准项目内的绝对路径，省略时使用项目根目录。"
          },
          "nodeId": {
            "type": "string",
            "description": "目标节点须与获准项目的节点一致。"
          },
          "providerId": {
            "type": "string"
          },
          "model": {
            "type": "string"
          },
          "tools": {
            "type": "array",
            "items": {
              "type": "string"
            },
            "description": "希望传给子代理的模块工具名，最多 200 项。内核按父任务实际绑定取交集，省略时为空。"
          },
          "timeoutSeconds": {
            "type": "integer",
            "minimum": 300,
            "maximum": 1800,
            "description": "后台子任务的时限，默认 300 秒。"
          },
          "wait": {
            "type": "boolean"
          }
        },
        "required": [
          "prompt",
          "role"
        ]
      },
      "output": {
        "type": "object",
        "properties": {
          "json": {
            "type": "string"
          }
        },
        "required": [
          "json"
        ],
        "additionalProperties": false
      }
    },
    {
      "name": "delegate-status",
      "description": "读取当前父任务的子代理状态与有界轨迹。用委派返回的 id 或 runId 查询。",
      "visibility": [
        "owner"
      ],
      "agentTool": true,
      "agentCallable": true,
      "readOnly": true,
      "idempotent": true,
      "parameters": {
        "type": "object",
        "properties": {
          "id": {
            "type": "string"
          },
          "runId": {
            "type": "string"
          }
        },
        "required": []
      },
      "output": {
        "type": "object",
        "properties": {
          "json": {
            "type": "string"
          }
        },
        "required": [
          "json"
        ],
        "additionalProperties": false
      }
    },
    {
      "name": "delegate-stop",
      "description": "停止当前父任务的指定子代理。用委派返回的 runId 或 id 定位原子任务。",
      "visibility": [
        "owner"
      ],
      "agentTool": true,
      "agentCallable": true,
      "idempotent": true,
      "parameters": {
        "type": "object",
        "properties": {
          "id": {
            "type": "string"
          },
          "runId": {
            "type": "string"
          }
        },
        "required": []
      },
      "output": {
        "type": "object",
        "properties": {
          "json": {
            "type": "string"
          }
        },
        "required": [
          "json"
        ],
        "additionalProperties": false
      }
    },
    {
      "name": "run-file-preview",
      "contract": "conversations",
      "description": "Open a Provider transfer for a Run in a Web owner's conversation.",
      "visibility": [
        "modules"
      ],
      "agentCallable": false,
      "agentTool": false,
      "readOnly": true,
      "retainInput": false,
      "parameters": {
        "type": "object",
        "properties": {
          "id": {
            "type": "string"
          },
          "runId": {
            "type": "string"
          },
          "providerId": {
            "type": "string"
          },
          "preview": {
            "type": "object",
            "properties": {},
            "additionalProperties": true
          }
        },
        "required": [
          "id",
          "runId",
          "providerId",
          "preview"
        ]
      },
      "output": {
        "type": "object",
        "properties": {
          "query": {
            "type": "string"
          },
          "version": {
            "type": "number"
          },
          "data": {
            "type": "object",
            "properties": {
              "port": {
                "type": "number"
              }
            },
            "required": [
              "port"
            ],
            "additionalProperties": false
          }
        },
        "required": [
          "query",
          "version",
          "data"
        ],
        "additionalProperties": false
      }
    },
    {
      "name": "run-template",
      "description": "按名称预览当前执行已登记的提示模板。",
      "visibility": [
        "owner"
      ],
      "agentTool": false,
      "agentCallable": false,
      "readOnly": true,
      "idempotent": true,
      "parameters": {
        "type": "object",
        "properties": {
          "id": {
            "type": "string"
          },
          "runId": {
            "type": "string"
          },
          "name": {
            "type": "string"
          }
        },
        "required": [
          "id",
          "runId",
          "name"
        ]
      },
      "output": {
        "type": "object",
        "properties": {
          "json": {
            "type": "string"
          }
        },
        "required": [
          "json"
        ],
        "additionalProperties": false
      }
    },
    {
      "name": "run-commands",
      "description": "读取当前对话所属提供方的命令目录。",
      "visibility": [
        "owner"
      ],
      "agentTool": false,
      "agentCallable": false,
      "readOnly": true,
      "idempotent": true,
      "parameters": {
        "type": "object",
        "properties": {
          "id": {
            "type": "string"
          },
          "runId": {
            "type": "string"
          }
        },
        "required": [
          "id"
        ]
      },
      "output": {
        "type": "object",
        "properties": {
          "json": {
            "type": "string"
          }
        },
        "required": [
          "json"
        ],
        "additionalProperties": false
      }
    },
    {
      "name": "transcript-page",
      "agentTool": false,
      "description": "Read one page of a conversation's execution history.",
      "visibility": [
        "owner"
      ],
      "readOnly": true,
      "idempotent": true,
      "parameters": {
        "type": "object",
        "properties": {
          "id": {
            "type": "string"
          },
          "runId": {
            "type": "string"
          },
          "cursor": {
            "type": "string"
          },
          "archive": {
            "type": "boolean",
            "description": "从 Chat 已落库的执行项分页，不调用提供方"
          }
        },
        "required": [
          "id",
          "runId"
        ]
      },
      "output": {
        "type": "object",
        "properties": {
          "json": {
            "type": "string"
          }
        },
        "required": [
          "json"
        ],
        "additionalProperties": false
      }
    },
    {
      "name": "delivery",
      "agentTool": false,
      "description": "按精确 receiptId 核对交付；模型文本不代表安装激活或验收",
      "visibility": [
        "owner"
      ],
      "idempotent": true,
      "parameters": {
        "type": "object",
        "properties": {
          "id": {
            "type": "string"
          },
          "receiptId": {
            "type": "string"
          }
        },
        "required": [
          "id",
          "receiptId"
        ]
      },
      "output": {
        "type": "object",
        "properties": {
          "json": {
            "type": "string"
          }
        },
        "required": [
          "json"
        ],
        "additionalProperties": false
      }
    },
    {
      "name": "settings",
      "agentTool": false,
      "readOnly": true,
      "description": "读取或校验新对话默认提供方及外部渠道默认工具策略",
      "visibility": [
        "owner"
      ],
      "idempotent": true,
      "parameters": {
        "type": "object",
        "properties": {
          "action": {
            "type": "string",
            "enum": [
              "read",
              "validate"
            ]
          },
          "values": {
            "type": "object",
            "properties": {
              "defaultProvider": {
                "type": "string"
              },
              "channelToolMode": {
                "type": "string",
                "enum": [
                  "none",
                  "selected",
                  "all"
                ]
              },
              "channelTools": {
                "type": "string"
              }
            },
            "additionalProperties": false
          }
        }
      },
      "output": {
        "type": "object",
        "properties": {
          "version": {
            "type": "number",
            "enum": [
              1
            ]
          },
          "sections": {
            "type": "array",
            "items": {
              "type": "object",
              "properties": {
                "id": {
                  "type": "string"
                },
                "title": {
                  "type": "string"
                }
              },
              "required": [
                "id",
                "title"
              ],
              "additionalProperties": true
            }
          },
          "values": {
            "type": "object",
            "properties": {
              "defaultProvider": {
                "type": "string"
              },
              "channelToolMode": {
                "type": "string",
                "enum": [
                  "none",
                  "selected",
                  "all"
                ]
              },
              "channelTools": {
                "type": "string"
              }
            },
            "required": [
              "defaultProvider",
              "channelToolMode",
              "channelTools"
            ],
            "additionalProperties": false
          }
        },
        "required": [
          "version",
          "sections",
          "values"
        ],
        "additionalProperties": false
      }
    },
    {
      "name": "observations",
      "agentTool": false,
      "readOnly": true,
      "description": "纯读取已公开的持久来源事件；不核对或启动 Agent；epoch+cursor恢复，撤回不泄漏旧片段",
      "visibility": [
        "owner"
      ],
      "idempotent": true,
      "parameters": {
        "type": "object",
        "properties": {
          "sourceEpoch": {
            "type": "string"
          },
          "after": {
            "type": "string"
          },
          "limit": {
            "type": "number",
            "description": "integer 1..50; default 50"
          },
          "maxBytes": {
            "type": "number",
            "description": "integer 1..32768; UTF-8 JSON bytes; metadata too small explicitly rejected"
          }
        },
        "required": []
      },
      "output": {
        "type": "object",
        "properties": {
          "json": {
            "type": "string"
          }
        },
        "required": [
          "json"
        ],
        "additionalProperties": false
      }
    },
    {
      "name": "request-status",
      "contract": "conversations",
      "agentTool": false,
      "readOnly": true,
      "description": "按原 Chat 发送或补充消息的精确请求标识读取持久状态。给出接收、原执行、已确认终态和是否生成答复。仅反映 Chat 记录，不证明其他应用已投递。Mind 只能读取已授权共享的会话。",
      "visibility": [
        "owner",
        "modules"
      ],
      "idempotent": true,
      "parameters": {
        "type": "object",
        "properties": {
          "requestId": {
            "type": "string"
          }
        },
        "required": [
          "requestId"
        ]
      },
      "output": {
        "type": "object",
        "properties": {
          "json": {
            "type": "string"
          }
        },
        "required": [
          "json"
        ],
        "additionalProperties": false
      }
    },
    {
      "name": "snapshot",
      "agentTool": false,
      "readOnly": true,
      "description": "纯读取已发送对象；可按 inventory token固定水位；范围缩小立即拒绝旧token",
      "visibility": [
        "owner"
      ],
      "idempotent": true,
      "parameters": {
        "type": "object",
        "properties": {
          "objectRef": {
            "type": "object",
            "properties": {
              "kind": {
                "type": "string",
                "enum": [
                  "message",
                  "operation",
                  "conversation",
                  "execution"
                ]
              },
              "id": {
                "type": "string"
              },
              "revision": {
                "type": "number"
              }
            },
            "required": [
              "kind",
              "id"
            ],
            "additionalProperties": false
          },
          "expectedRevision": {
            "type": "number"
          },
          "snapshotToken": {
            "type": "string"
          },
          "cursor": {
            "type": "string"
          },
          "limit": {
            "type": "number",
            "description": "integer 1..50; default 50"
          },
          "maxBytes": {
            "type": "number",
            "description": "integer 1..32768; UTF-8 JSON bytes; metadata too small explicitly rejected"
          }
        },
        "required": [
          "objectRef"
        ]
      },
      "output": {
        "type": "object",
        "properties": {
          "json": {
            "type": "string"
          }
        },
        "required": [
          "json"
        ],
        "additionalProperties": false
      }
    },
    {
      "name": "observation-inventory",
      "agentTool": false,
      "readOnly": true,
      "description": "固定来源epoch、范围版本和高水位的有界重建清单；token五分钟/进程重启失效",
      "visibility": [
        "owner"
      ],
      "idempotent": true,
      "parameters": {
        "type": "object",
        "properties": {
          "snapshotToken": {
            "type": "string"
          },
          "cursor": {
            "type": "string"
          },
          "limit": {
            "type": "number",
            "description": "integer 1..50; default 50"
          },
          "maxBytes": {
            "type": "number",
            "description": "integer 1..32768; UTF-8 JSON bytes; metadata too small explicitly rejected"
          }
        },
        "required": []
      },
      "output": {
        "type": "object",
        "properties": {
          "json": {
            "type": "string"
          }
        },
        "required": [
          "json"
        ],
        "additionalProperties": false
      }
    },
    {
      "name": "observation-scope",
      "agentTool": false,
      "readOnly": true,
      "description": "owner学习范围：默认关闭，只从开启后新提交消息；版本化排除/私密立即撤回，不回扫历史",
      "visibility": [
        "owner"
      ],
      "idempotent": false,
      "parameters": {
        "type": "object",
        "properties": {
          "expectedRevision": {
            "type": "number"
          },
          "enabled": {
            "type": "boolean"
          },
          "conversationId": {
            "type": "string"
          },
          "excluded": {
            "type": "boolean"
          },
          "private": {
            "type": "boolean"
          }
        },
        "required": []
      },
      "output": {
        "type": "object",
        "properties": {
          "json": {
            "type": "string"
          }
        },
        "required": [
          "json"
        ],
        "additionalProperties": false
      }
    }
  ],
  "metadata": {
    "schema": 1,
    "title": "Chat",
    "titleZh": "对话",
    "description": "使用已配置的提供方聊天并继续私有会话。",
    "descriptionEn": "Chat with configured providers and continue private conversations.",
    "category": "Core",
    "categoryZh": "核心组件",
    "icon": "message-square"
  }
};
