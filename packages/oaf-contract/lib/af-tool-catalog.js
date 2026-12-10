/**
 * AF 工具线上 schema 目录（由 e2e/af/gen-tool-catalog.mjs 从 golden/llm-wire.json 生成，勿手改）。
 * 来源：钉版基线 a98771a3bed991c4343917f01ae7159f61118728 的 AF 实发给模型的 tools[].function（SDK 内置 + 自定义工具）。
 * dsh 的模型请求经 oaf-server 的 wire 门面按名字套用这里的 description / parameters；
 * 工具的执行实现见 @oaf/oaf-tools 的 AF 命名门面（同名工具）。
 */

export const AF_TOOL_SCHEMAS = {
  "echo": {
    "description": "Echo back the input text. Useful for testing tool invocation.",
    "parameters": {
      "type": "object",
      "properties": {
        "text": {
          "type": "string",
          "description": "Text to echo back"
        }
      },
      "required": [
        "text"
      ]
    }
  },
  "edit_file": {
    "description": "Perform exact string replacement in a file. The old_string must be unique unless replace_all is true.",
    "parameters": {
      "type": "object",
      "properties": {
        "path": {
          "type": "string",
          "description": "File to edit"
        },
        "old_string": {
          "type": "string",
          "description": "Text to find"
        },
        "replace_all": {
          "type": "boolean",
          "description": "Replace all occurrences (default: false)"
        },
        "new_string": {
          "type": "string",
          "description": "Replacement text"
        }
      },
      "required": [
        "path",
        "old_string",
        "new_string"
      ]
    }
  },
  "execute": {
    "description": "Execute a shell command. Use for git, npm, build, test, and other terminal operations. Returns combined output and exit code. If a dedicated tool exists (e.g., read_file, write_file), you MUST use it instead of shell commands.",
    "parameters": {
      "type": "object",
      "properties": {
        "command": {
          "type": "string",
          "description": "Shell command to execute"
        },
        "timeout": {
          "type": "integer",
          "description": "Timeout in seconds (default: 30)"
        },
        "working_directory": {
          "type": "string",
          "description": "Working directory (relative to workspace root, optional)"
        }
      },
      "required": [
        "command"
      ]
    }
  },
  "get_current_time": {
    "description": "Returns the current time in a given IANA timezone.",
    "parameters": {
      "type": "object",
      "properties": {
        "timezone": {
          "type": "string",
          "description": "IANA timezone, e.g. Asia/Shanghai"
        }
      },
      "required": [
        "timezone"
      ]
    }
  },
  "glob_files": {
    "description": "Find files matching a glob pattern. Returns at most 200 files by default to keep tool output bounded.",
    "parameters": {
      "type": "object",
      "properties": {
        "path": {
          "type": "string",
          "description": "Base directory to search from"
        },
        "pattern": {
          "type": "string",
          "description": "Glob pattern (e.g., **/*.java)"
        },
        "limit": {
          "type": "integer",
          "description": "Maximum files to return (default/recommended: 200; hard maximum: 1000)"
        }
      },
      "required": [
        "pattern"
      ]
    }
  },
  "grep_files": {
    "description": "Search file contents for a literal text pattern. Returns at most 100 matches by default to keep tool output bounded.",
    "parameters": {
      "type": "object",
      "properties": {
        "path": {
          "type": "string",
          "description": "Directory or file to search"
        },
        "pattern": {
          "type": "string",
          "description": "Literal text pattern to search for"
        },
        "glob": {
          "type": "string",
          "description": "Optional file glob filter (e.g., *.java)"
        },
        "limit": {
          "type": "integer",
          "description": "Maximum matches to return (default/recommended: 100; hard maximum: 1000)"
        }
      },
      "required": [
        "pattern"
      ]
    }
  },
  "list_files": {
    "description": "List files and directories at the given path.",
    "parameters": {
      "type": "object",
      "properties": {
        "path": {
          "type": "string",
          "description": "Directory path to list"
        }
      },
      "required": [
        "path"
      ]
    }
  },
  "load_skill_through_path": {
    "description": "Load and return a skill resource by its skill id and a path relative to the skill root.\n\nPath rules:\n- Use path=\"SKILL.md\" to load the skill's markdown documentation.\n- Use exact resource paths listed by the skill, e.g. \"references/guide.md\" or \"scripts/run.py\".\n- Do not use '.', './', the skill directory itself, or an absolute path.",
    "parameters": {
      "type": "object",
      "required": [
        "skillId",
        "path"
      ],
      "properties": {
        "skillId": {
          "description": "Unique skill identifier listed in the current <available_skills> block.",
          "type": "string"
        },
        "path": {
          "description": "Exact resource path within the skill. Use 'SKILL.md' for the skill's instructions; do not use '.', './', directories, or absolute paths.",
          "type": "string"
        }
      }
    }
  },
  "memory_get": {
    "description": "Read specific lines from a memory file. Use after memory_search to pull full context around matched lines. Path is relative to workspace.",
    "parameters": {
      "type": "object",
      "properties": {
        "endLine": {
          "type": "integer",
          "description": "End line number (1-based, inclusive)"
        },
        "path": {
          "type": "string",
          "description": "Relative path to the memory file (e.g., MEMORY.md or memory/2026-04-01.md)"
        },
        "startLine": {
          "type": "integer",
          "description": "Start line number (1-based, inclusive)"
        }
      },
      "required": [
        "path",
        "startLine",
        "endLine"
      ]
    }
  },
  "memory_save": {
    "description": "Persist one or more facts to long-term memory. Use whenever the user asks you to remember something, or when you observe important preferences, decisions, or context worth keeping across conversations. Do NOT use write_file or edit_file on MEMORY.md — always use this tool instead.",
    "parameters": {
      "type": "object",
      "properties": {
        "content": {
          "type": "string",
          "description": "Markdown bullet list of facts to remember. Each bullet should be a concise, self-contained fact. Example:\\n- User prefers dark mode\\n- Project deadline is 2026-07-01"
        }
      },
      "required": [
        "content"
      ]
    }
  },
  "memory_search": {
    "description": "Search through long-term memory files (MEMORY.md and memory/*.md) for relevant information. Use before answering questions about prior work, decisions, dates, people, preferences, or todos.",
    "parameters": {
      "type": "object",
      "properties": {
        "query": {
          "type": "string",
          "description": "Keywords to search for in memory files"
        }
      },
      "required": [
        "query"
      ]
    }
  },
  "plan_enter": {
    "description": "Enter PLAN mode: a read-only phase for investigating the codebase and designing an approach before making any changes. While in plan mode you cannot edit files or run mutating commands; use plan_write to record your plan and plan_exit when you are ready to execute. Use this for non-trivial, multi-step, or ambiguous tasks.",
    "parameters": {
      "type": "object",
      "properties": {}
    }
  },
  "plan_exit": {
    "description": "Finish planning and request permission to start executing the plan. This pauses for the user to approve your plan. On approval you return to BUILD mode and may modify files; on rejection you stay in PLAN mode and should revise.",
    "parameters": {
      "type": "object",
      "properties": {
        "summary": {
          "description": "Optional short summary of the plan for the user to approve.",
          "type": "string"
        }
      }
    }
  },
  "plan_write": {
    "description": "Create or overwrite the current plan as a markdown document. Pass the COMPLETE plan content; it replaces the file. Use clear sections (goal, steps, risks, verification).",
    "parameters": {
      "type": "object",
      "required": [
        "content"
      ],
      "properties": {
        "content": {
          "description": "The full markdown plan content.",
          "type": "string"
        }
      }
    }
  },
  "present_file": {
    "description": "Register a file produced in the workspace (report/image/document/zip package) to the platform so the user can download it. MUST be called for any generated output file. Provide file_path (workspace-relative, e.g. outputs/report.txt or /workspace/outputs/x.png); the file content is read directly from the workspace by the platform. Returns JSON with file_id/file_name/mime_type/size.",
    "parameters": {
      "type": "object",
      "properties": {
        "file_path": {
          "type": "string",
          "description": "Workspace path of the file to present"
        },
        "file_content_base64": {
          "type": "string",
          "description": "Base64-encoded file content (optional; non-sandbox only)"
        }
      },
      "required": [
        "file_path"
      ]
    }
  },
  "present_files": {
    "description": "Register multiple files produced in the workspace at once so the user can download them. Provide file_paths (list of workspace-relative paths, max 20). Returns JSON with files[] and errors[].",
    "parameters": {
      "type": "object",
      "properties": {
        "file_paths": {
          "type": "array",
          "items": {
            "type": "string"
          },
          "description": "List of workspace paths to present (max 20)"
        }
      },
      "required": [
        "file_paths"
      ]
    }
  },
  "present_url": {
    "description": "Register an EXTERNAL resource (an http(s) URL produced by another system, e.g. the download_url returned by the create_oaf_zip platform tool) as a user-downloadable deliverable card. MUST be called to deliver any externally-hosted artifact; the card appears immediately and in session history replay. The url must match the configured external prefix allowlist. Returns JSON with file_id/file_name/mime_type/size.",
    "parameters": {
      "type": "object",
      "properties": {
        "size": {
          "type": "integer",
          "description": "Artifact size in bytes if known (optional)"
        },
        "mime_type": {
          "type": "string",
          "description": "MIME type (optional, default application/octet-stream)"
        },
        "file_name": {
          "type": "string",
          "description": "Display/download file name, e.g. weather-agent.zip"
        },
        "url": {
          "type": "string",
          "description": "External http(s) URL of the artifact (e.g. download_url from create_oaf_zip)"
        }
      },
      "required": [
        "file_name",
        "url"
      ]
    }
  },
  "propose_skill": {
    "description": "Propose a brand-new skill in one shot: pass name, description, body, and optional scripts. Equivalent to skill_manage(create) + multiple skill_manage(write_file) calls but doesn't require you to hand-write the YAML frontmatter. Use this when you've just discovered a reusable approach and want to commit it without re-deriving the SKILL.md format.",
    "parameters": {
      "type": "object",
      "properties": {
        "name": {
          "description": "Skill name (kebab/snake case).",
          "type": "string"
        },
        "description": {
          "description": "One-sentence description of when this skill should be used.",
          "type": "string"
        },
        "body": {
          "description": "Markdown body of SKILL.md (no frontmatter — added for you).",
          "type": "string"
        },
        "scripts": {
          "description": "Optional list of {path, content} pairs to add as scripts/.",
          "type": "array",
          "items": {
            "required": [
              "path",
              "content"
            ],
            "type": "object",
            "properties": {
              "content": {
                "type": "string"
              },
              "path": {
                "type": "string"
              }
            }
          }
        }
      },
      "required": [
        "name",
        "description",
        "body"
      ]
    }
  },
  "read_file": {
    "description": "Read file content with line numbers. Supports pagination via offset and limit.",
    "parameters": {
      "type": "object",
      "properties": {
        "path": {
          "type": "string",
          "description": "File path to read"
        },
        "offset": {
          "type": "integer",
          "description": "Start line (0-indexed). Default: 0 (from beginning)"
        },
        "limit": {
          "type": "integer",
          "description": "Max lines to return. Default: 0 (all lines)"
        }
      },
      "required": [
        "path"
      ]
    }
  },
  "session_history": {
    "description": "Get the conversation history for a specific session. Returns the messages in the session.",
    "parameters": {
      "type": "object",
      "properties": {
        "agentId": {
          "type": "string",
          "description": "Agent ID"
        },
        "lastN": {
          "type": "integer",
          "description": "Number of recent messages to return (default: 20)"
        },
        "sessionId": {
          "type": "string",
          "description": "AgentStateStore Session ID"
        }
      },
      "required": [
        "agentId",
        "sessionId"
      ]
    }
  },
  "session_list": {
    "description": "List available sessions for an agent, showing session IDs and metadata.",
    "parameters": {
      "type": "object",
      "properties": {
        "agentId": {
          "type": "string",
          "description": "Agent ID to list sessions for"
        }
      },
      "required": [
        "agentId"
      ]
    }
  },
  "session_search": {
    "description": "Search past session transcripts for a keyword or phrase. Returns matching entries with session context.",
    "parameters": {
      "type": "object",
      "properties": {
        "agentId": {
          "type": "string",
          "description": "Agent ID to search sessions for"
        },
        "maxResults": {
          "type": "integer",
          "description": "Maximum number of results to return (default: 10)"
        },
        "query": {
          "type": "string",
          "description": "Search query (keyword or phrase)"
        }
      },
      "required": [
        "query"
      ]
    }
  },
  "skill_manage": {
    "description": "Author, edit, patch, and archive procedural skills in the agent's workspace. Use this when you discover a reusable approach to a task type that future calls should be able to apply directly without rediscovery.\n\nSix actions (pass via 'action' parameter):\n  - create      : write a new SKILL.md (frontmatter must include name + description)\n  - edit        : full-rewrite the SKILL.md of an existing skill\n  - patch       : exact-string find-and-replace in SKILL.md or a support file\n  - write_file  : add/overwrite references/, templates/, scripts/, or assets/ file\n  - remove_file : delete a single support file\n  - delete      : archive the entire skill directory (non-destructive, moves to .archive/)\n\nNew skills become immediately visible on the next reasoning turn.",
    "parameters": {
      "type": "object",
      "properties": {
        "action": {
          "description": "Which sub-operation to perform.",
          "type": "string",
          "enum": [
            "create",
            "edit",
            "patch",
            "write_file",
            "remove_file",
            "delete"
          ]
        },
        "name": {
          "description": "Skill name (lowercase letters/digits/dots/underscores/hyphens, max 64 chars).",
          "type": "string"
        },
        "content": {
          "description": "Full SKILL.md content (frontmatter + body). Required for create/edit.",
          "type": "string"
        },
        "old_string": {
          "description": "Required for patch: the exact text to replace.",
          "type": "string"
        },
        "new_string": {
          "description": "Required for patch: the replacement text (empty string deletes).",
          "type": "string"
        },
        "replace_all": {
          "description": "If true, patch every occurrence; default false (must be unique).",
          "type": "boolean"
        },
        "file_path": {
          "description": "For write_file/remove_file: path relative to skill root, must start with references/, templates/, scripts/, or assets/. For patch: optional target file (defaults to SKILL.md).",
          "type": "string"
        },
        "file_content": {
          "description": "Required for write_file: the file body.",
          "type": "string"
        },
        "absorbed_into": {
          "description": "For delete: name of the umbrella skill that absorbed this one, or empty string for pure pruning. Optional.",
          "type": "string"
        }
      },
      "required": [
        "action",
        "name"
      ]
    }
  },
  "wait_async_results": {
    "description": "Wait for background async tool, subagent, or teammate results. Prefer barrier mode: task_ids waits until those specific tasks are all terminal and returns their results in this tool output; wait_all=true waits for the snapshot of currently running tasks (tasks created while waiting are not added) and also returns their results. Without task_ids and without wait_all, this is legacy inbox-any mode: returns when ANY inbox message arrives — not wait-all. For must-collect-all groups use task_ids or wait_all=true. Also covers AgentTeams teammate work via the external-work probe. Max timeout is 120 seconds. If you have already waited without results, use task_list or task_output(block=false) to check status instead of waiting again.",
    "parameters": {
      "type": "object",
      "properties": {
        "wait_all": {
          "type": "boolean",
          "description": "Optional barrier mode. When true and task_ids is empty, wait for the snapshot of currently non-terminal tasks in this session and embed their results. Tasks created later are not added to the wait set. Not the same as legacy no-arg inbox-any wait."
        },
        "timeout_seconds": {
          "type": "integer",
          "description": "Maximum seconds to wait. Default 60, max 120. Values above 120 are clamped."
        },
        "task_ids": {
          "type": "string",
          "description": "Optional comma-separated task IDs to wait for. When set, the tool returns only after all listed tasks are terminal (or timeout), and embeds each task's result in the response."
        }
      },
      "required": [
        "timeout_seconds"
      ]
    }
  },
  "web_fetch": {
    "description": "Fetch content from an HTTP(S) URL and return a truncated text preview.",
    "parameters": {
      "type": "object",
      "properties": {
        "max_chars": {
          "type": "integer",
          "description": "Max characters to return (default 20000)"
        },
        "url": {
          "type": "string",
          "description": "HTTP or HTTPS URL to fetch"
        }
      },
      "required": [
        "url"
      ]
    }
  },
  "web_search": {
    "description": "Search the web for information. Requires TAVILY_API_KEY. Returns titles, URLs and snippets.",
    "parameters": {
      "type": "object",
      "properties": {
        "query": {
          "type": "string",
          "description": "Search query"
        },
        "max_results": {
          "type": "integer",
          "description": "Maximum results (default 5)"
        }
      },
      "required": [
        "query"
      ]
    }
  },
  "write_file": {
    "description": "Write content to a new file, creating parent directories if needed.",
    "parameters": {
      "type": "object",
      "properties": {
        "path": {
          "type": "string",
          "description": "Target file path"
        },
        "content": {
          "type": "string",
          "description": "File content to write"
        }
      },
      "required": [
        "path",
        "content"
      ]
    }
  }
};

/** AF SDK 内置工具名（恒对模型可见，不受会话级工具白名单收敛；顺序即目录序）。 */
export const AF_BUILTIN_TOOL_NAMES = Object.freeze(["edit_file","glob_files","grep_files","list_files","load_skill_through_path","memory_get","memory_save","memory_search","plan_enter","plan_exit","plan_write","propose_skill","read_file","session_history","session_list","session_search","skill_manage","wait_async_results","web_fetch","web_search","write_file"]);

/** AF 自定义工具名（AGENTS.md「自定义工具」表；受会话级工具白名单收敛）。 */
export const AF_CUSTOM_TOOL_NAMES = Object.freeze(["echo","get_current_time","present_file","present_files","present_url"]);
