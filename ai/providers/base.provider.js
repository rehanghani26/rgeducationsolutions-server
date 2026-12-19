// File: base.provider.js
// Abstract base class for AI providers.
//
// All provider implementations (Groq, Gemini) must extend this class
// and implement the generateWithTools() method.
//
// This ensures the rest of the application (ai.service.js) never
// needs to know which provider is in use.

export class AIProvider {
  constructor(name) {
    this.name = name;
  }

  // Send messages to the AI with tool/function-calling support.
  //
  //   Conversation history including system prompt as first message.
  //   roles: 'system' | 'user' | 'assistant'
  //
  //   Tool definitions in the provider-specific format (normalized by each provider).
  async generateWithTools(messages, tools, options = {}) {
    throw new Error(`${this.name}.generateWithTools() is not implemented`);
  }
}


