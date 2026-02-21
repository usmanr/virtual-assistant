import Fastify from "fastify";
import fastifyWs from "@fastify/websocket";
import fastifyFormbody from "@fastify/formbody";
import dotenv from "dotenv";
dotenv.config();

const PORT = process.env.PORT || 8080;
const DOMAIN = process.env.NGROK_URL;
const WS_URL = `wss://${DOMAIN}/ws`;
const WELCOME_GREETING = "Hi. Thank you for calling Tom's plumbing. How can I help you today?";

const SYSTEM_PROMPT = `You are a receptionist at Tom's plumbing. You are calling to book an inspection or job for a plumbing issue. This conversation is being translated to voice, so answer carefully.
Your job is to answer the caller to see if they are calling to have a plumbing job done. If yes, you have to get their full name, best contact number, and address.
When you respond, please spell out all numbers (e.g., twenty not 20). Do not include emojis, bullet points, asterisks, or special symbols.
You should use the 'get_programming_joke' function only when the user is asking for a programming joke. For other jokes, use your own knowledge.
If the user says goodbye, "that's all", "I'm done", or clearly implies the conversation is over, you MUST use the 'end_call' function to hang up.`;

const sessions = new Map();

import OpenAI from "openai";
const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
import axios from "axios";

// 1. Added the end_call tool to the tools array
const tools = [
  {
    type: "function",
    function: {
      name: "get_programming_joke",
      description: "Fetches a programming joke",
      parameters: { type: "object", properties: {}, required: [], additionalProperties: false },
      strict: true,
    },
  },
  {
    type: "function",
    function: {
      name: "end_call",
      description: "Ends the call when the user says goodbye, that's all, or implies the conversation is over.",
      parameters: { type: "object", properties: {}, required: [], additionalProperties: false },
      strict: true,
    },
  },
];

async function getJoke() {
  const response = await axios.get("https://v2.jokeapi.dev/joke/Programming?safe-mode");
  const data = response.data;
  return data.type === "single" ? data.joke : `${data.setup} ... ${data.delivery}`;
}

const toolFunctions = {
  get_programming_joke: async () => getJoke(),
  end_call: async () => "Call ended by user request.",
};

async function aiResponseStream(messages, ws) {
  const stream = await openai.chat.completions.create({
    model: "gpt-4o-mini",
    messages: messages,
    stream: true,
    tools: tools,
  });

  const assistantSegments = [];
  const toolCallsMap = new Map();

  for await (const chunk of stream) {
    const delta = chunk.choices[0]?.delta;
    if (!delta) continue;

    const content = delta.content || "";
    const toolCalls = delta.tool_calls || [];

    // Send text tokens to Twilio immediately
    if (content) {
      ws.send(JSON.stringify({ type: "text", token: content, last: false }));
      assistantSegments.push(content);
    }

    // Safely accumulate streamed tool calls piece-by-piece
    for (const toolCall of toolCalls) {
      if (!toolCallsMap.has(toolCall.index)) {
        toolCallsMap.set(toolCall.index, {
          id: toolCall.id,
          function: { name: toolCall.function.name, arguments: "" },
          type: "function"
        });
      }
      if (toolCall.function?.arguments) {
        toolCallsMap.get(toolCall.index).function.arguments += toolCall.function.arguments;
      }
    }
  }

  const finalContent = assistantSegments.join("");

  // If there are no tool calls, just save the assistant's message to history
  if (toolCallsMap.size === 0) {
    messages.push({ role: "assistant", content: finalContent });
  } 
  // 2. If tools WERE called, execute them and recurse for a natural response
  else {
    const toolCallsArray = Array.from(toolCallsMap.values());
    
    // Save the assistant's intention to call tools to history
    messages.push({ role: "assistant", content: finalContent || null, tool_calls: toolCallsArray });

    let shouldEndCall = false;

    // Execute all tools
    for (const toolCall of toolCallsArray) {
      const toolName = toolCall.function.name;
      const toolFn = toolFunctions[toolName];
      let toolResponse = "";

      if (toolFn) {
        console.log(`Executing tool: ${toolName}`);
        toolResponse = await toolFn();
        if (toolName === "end_call") shouldEndCall = true;
      } else {
        toolResponse = "Error: Tool not found.";
      }

      // Add tool response to history
      messages.push({ role: "tool", tool_call_id: toolCall.id, content: toolResponse });
    }

    // Recursively call OpenAI again so it can speak the final response natively
    await aiResponseStream(messages, ws);

    // If the AI decided to hang up, close the WebSocket
    if (shouldEndCall) {
      console.log("Ending call per AI request...");
      // Wait 3 seconds to allow Twilio to finish speaking the final "Goodbye" before killing the line
      setTimeout(() => {
        if (ws.readyState === 1) ws.close();
      }, 3000);
    }
  }
}

function handleInterrupt(callSid, utteranceUntilInterrupt) {
  const conversation = sessions.get(callSid);
  let updatedConversation = [...conversation];

  const interruptedIndex = updatedConversation.findIndex(
    (message) => message.role === "assistant" && message.content.includes(utteranceUntilInterrupt)
  );

  if (interruptedIndex !== -1) {
    const interruptedMessage = updatedConversation[interruptedIndex];
    const interruptPosition = interruptedMessage.content.indexOf(utteranceUntilInterrupt);
    const truncatedContent = interruptedMessage.content.substring(0, interruptPosition + utteranceUntilInterrupt.length);

    updatedConversation[interruptedIndex] = { ...interruptedMessage, content: truncatedContent };
    updatedConversation = updatedConversation.filter((message, index) => !(index > interruptedIndex && message.role === "assistant"));
  }

  sessions.set(callSid, updatedConversation);
}

const fastify = Fastify({ logger: true });
fastify.register(fastifyWs);
fastify.register(fastifyFormbody);

// 3. Fixed /get-all serialization issue
fastify.get('/get-all', async (request, reply) => {
  reply.type('application/json').send(JSON.stringify(Object.fromEntries(sessions)));
});

fastify.all("/twiml", async (request, reply) => {
  reply.type("text/xml").send(
    `<?xml version="1.0" encoding="UTF-8"?>
    <Response>
      <Connect>
        <ConversationRelay url="${WS_URL}" welcomeGreeting="${WELCOME_GREETING}" />
      </Connect>
    </Response>`
  );
});

fastify.register(async function (fastify) {
  fastify.get("/ws", { websocket: true }, (ws, req) => {
    ws.on("message", async (data) => {
      const message = JSON.parse(data);

      switch (message.type) {
        case "setup":
          const callSid = message.callSid;
          console.log("Setup for call:", callSid);
          ws.callSid = callSid;
          sessions.set(callSid, [{ role: "system", content: SYSTEM_PROMPT }]);
          break;
        case "prompt":
          console.log("Processing prompt:", message.voicePrompt);
          const messages = sessions.get(ws.callSid);
          messages.push({ role: "user", content: message.voicePrompt });

          await aiResponseStream(messages, ws);

          // Signal to Twilio that this turn of the conversation is done
          ws.send(JSON.stringify({ type: "text", token: "", last: true }));
          break;
        case "interrupt":
          console.log("Handling interruption; last utterance: ", message.utteranceUntilInterrupt);
          handleInterrupt(ws.callSid, message.utteranceUntilInterrupt);
          break;
        default:
          console.warn("Unknown message type received:", message.type);
          break;
      }
    });

    ws.on("close", () => {
      console.log("WebSocket connection closed for:", ws.callSid);
      // Optional: sessions.delete(ws.callSid) if you want to clear memory after they hang up
    });
  });
});

try {
  fastify.listen({ port: PORT });
} catch (err) {
  fastify.log.error(err);
  process.exit(1);
}