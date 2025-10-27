const http = require("node:http");
const requestLib = require("request");
const fs = require("node:fs");
const path = require("node:path");
const yaml = require("js-yaml");
let bridge;

const PORT = 9898;
const CONFIG_PATH = "odoo-config.yaml";
const CONFIG = yaml.load(fs.readFileSync(CONFIG_PATH, "utf8"));

// Cache to store recent Matrix messages (to prevent echo/duplicates)
const MATRIX_MESSAGE_CACHE = new Map();
const CACHE_EXPIRY_MS = 5000; // 5 seconds

function addToMatrixCache(messageBody) {
  const key = messageBody.trim().toLowerCase();
  MATRIX_MESSAGE_CACHE.set(key, Date.now());

  // Clean up old entries periodically
  if (MATRIX_MESSAGE_CACHE.size > 100) {
    const now = Date.now();
    for (const [cacheKey, timestamp] of MATRIX_MESSAGE_CACHE.entries()) {
      if (now - timestamp > CACHE_EXPIRY_MS) {
        MATRIX_MESSAGE_CACHE.delete(cacheKey);
      }
    }
  }
}

function isFromMatrix(messageBody) {
  const key = messageBody.trim().toLowerCase();
  const timestamp = MATRIX_MESSAGE_CACHE.get(key);
  if (!timestamp) return false;

  // Check if message is recent (within cache expiry time)
  if (Date.now() - timestamp > CACHE_EXPIRY_MS) {
    MATRIX_MESSAGE_CACHE.delete(key);
    return false;
  }

  return true;
}

function saveConfig() {
  fs.writeFileSync(CONFIG_PATH, yaml.dump(CONFIG, { lineWidth: -1 }));
  console.log("Config updated and saved to", CONFIG_PATH);
}

// Matrix user creation function
async function createMatrixUser(username, password) {
  const homeserverUrl = "https://matrix.leonix.vn";
  const registrationToken = "see-with-Fresh-eyes-KMS";

  try {
    console.log(`Creating Matrix user: ${username}`);

    // Step 1: Request registration session (returns 401 with session info)
    const sessionResponse = await fetch(`${homeserverUrl}/_matrix/client/v3/register`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        username: username,
        password: password
      })
    });

    // 401 is expected - it contains the session and required auth flows
    if (sessionResponse.status !== 401) {
      const errorData = await sessionResponse.text();
      console.error('Step 1 failed:', sessionResponse.status, errorData);
      throw new Error(`Registration session request failed: ${sessionResponse.status}`);
    }

    const sessionData = await sessionResponse.json();
    console.log('Registration session obtained:', sessionData.session);

    // Step 2: Complete registration with token
    const registrationResponse = await fetch(`${homeserverUrl}/_matrix/client/v3/register`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        username: username,
        password: password,
        auth: {
          type: "m.login.registration_token",
          session: sessionData.session,
          token: registrationToken
        }
      })
    });

    if (!registrationResponse.ok) {
      const errorData = await registrationResponse.text();
      console.error('Step 2 failed:', registrationResponse.status, errorData);
      throw new Error(`User registration failed: ${registrationResponse.status}`);
    }

    const result = await registrationResponse.json();
    console.log(`Matrix user created successfully: ${result.user_id}`);
    return result;

  } catch (error) {
    console.error('Failed to create Matrix user:', error.message);
    throw error;
  }
}

async function handleMatrixAttachment(event, odooChannelId, odooAuthorId) {
  const intent = bridge.getIntent("@odoo_bot:matrix.leonix.vn");
  const content = event.content;

  try {
    // Get the file URL and download the attachment
    const mxcUrl = content.url;
    if (!mxcUrl || !mxcUrl.startsWith('mxc://')) {
      console.error('Invalid Matrix content URL:', mxcUrl);
      return;
    }

    // Get file info
    const fileName = content.body || content.filename || 'attachment';
    const mimeType = content.info?.mimetype || 'application/octet-stream';
    const fileSize = content.info?.size || 0;

    console.log(`MXC URL: ${mxcUrl}`);

    // Create temporary file
    const tempDir = path.join(__dirname, 'temp');
    if (!fs.existsSync(tempDir)) {
      fs.mkdirSync(tempDir);
    }

    const tempFilePath = path.join(tempDir, fileName);

    // Download the file using the original MXC URI
    await downloadFile(mxcUrl, tempFilePath);

    // Read file as base64 for sending to Odoo
    const fileData = fs.readFileSync(tempFilePath);
    const base64Data = fileData.toString('base64');

    // Send to Odoo with attachment data
    requestLib({
      method: "POST",
      json: true,
      uri: CONFIG.odoo_webhook,
      body: {
        res_id: Number(odooChannelId),
        body: `Shared a file: ${fileName}`,
        attachment_data: base64Data,
        attachment_name: fileName,
        attachment_mimetype: mimeType,
        attachment_size: fileSize,
        ...(odooAuthorId && { author_id: Number(odooAuthorId) }),
      },
    }, function (err, res) {
      // Clean up temp file
      try {
        fs.unlinkSync(tempFilePath);
      } catch (cleanupError) {
        console.warn('Failed to clean up temp file:', cleanupError.message);
      }

      if (err) {
        console.log("HTTP Error for attachment:", err);
      } else {
        console.log(`Attachment sent: ${fileName} (HTTP ${res.statusCode})`);
      }
    });

  } catch (error) {
    console.error('Failed to handle Matrix attachment:', error);
  }
}

function downloadFile(url, filePath) {
  return new Promise((resolve, reject) => {
    // Get the bot client for authenticated requests
    const botClient = bridge.getBot().getClient();

    // Use the authenticated Matrix client to download the file
    botClient.downloadContent(url)
      .then(result => {
        fs.writeFileSync(filePath, result.data);
        resolve();
      })
      .catch(err => {
        reject(err);
      });
  });
}

function stripHtml(html) {
  return html.replace(/<[^>]*>/g, "").trim();
}

function getOdooPartnerId(matrixUserId) {
  // Extract the username from Matrix user ID
  // "@odoo_admin:matrix.leonix.vn" → "admin"
  const match = matrixUserId.match(/@(.+):matrix\.leonix\.vn$/);
  if (!match) {
    console.log("No regex match for:", matrixUserId);
    return null;
  }

  const username = match[1];
  console.log(
    `DEBUG: matrixUserId="${matrixUserId}", match="${match}", username="${username}"`,
  );

  // Find the partner ID from user_mappings (reverse lookup)
  for (const [partnerId, mappedUsername] of Object.entries(
    CONFIG.user_mappings,
  )) {
    if (mappedUsername === username) {
      return partnerId;
    }
  }

  return null;
}

async function handleChannelUpdate(channelData) {
  const intent = bridge.getIntent("@odoo_bot:matrix.leonix.vn");
  const channelId = String(channelData.id);
  const existingRoomId = CONFIG.channel_mappings[channelId];

  // Get Matrix user IDs for all partners
  const matrixUserIds = channelData.channel_partner_ids.map((partnerId) => {
    const userName = CONFIG.user_mappings[String(partnerId)];
    return userName
      ? `@${userName}:matrix.leonix.vn`
      : `@odoo_${partnerId}:matrix.leonix.vn`;
  });

  if (existingRoomId) {
    // Room exists, update the room and manage users
    try {
      console.log(
        `Updating existing room ${existingRoomId} for channel ${channelData.id}`,
      );

      // Update room name and topic (with permission handling)
      try {
        // Get current room state to check if updates are needed
        const currentState = await intent.roomState(existingRoomId);
        const nameEvent = currentState.find(event => event.type === 'm.room.name');
        const topicEvent = currentState.find(event => event.type === 'm.room.topic');

        const currentName = nameEvent?.content?.name;
        const currentTopic = topicEvent?.content?.topic;
        const newTopic = channelData.description || `Channel for ${channelData.name}`;

        // Only update if values have changed
        if (currentName !== channelData.name) {
          await intent.setRoomName(existingRoomId, channelData.name);
          console.log(`Updated room name from "${currentName}" to "${channelData.name}"`);
        }

        if (currentTopic !== newTopic) {
          await intent.setRoomTopic(existingRoomId, newTopic);
          console.log(`Updated room topic from "${currentTopic}" to "${newTopic}"`);
        }
      } catch (permError) {
        console.warn(
          `Permission denied for updating room ${existingRoomId}: ${permError.message}`,
        );
        console.log(
          "Skipping room name/topic update due to insufficient permissions",
        );
      }

      // Get current room members to determine who to invite/remove
      console.log(`Getting current members for room ${existingRoomId}`);
      const roomState = await intent.roomState(existingRoomId);
      const memberEvents = roomState.filter(
        (event) =>
          event.type === "m.room.member" && event.content.membership === "join",
      );
      const currentMemberIds = memberEvents.map((event) => event.state_key);

      // Filter out the bot itself from member management
      const botUserId = "@odoo_bot:matrix.leonix.vn";
      const filteredCurrentMembers = currentMemberIds.filter(
        (id) => id !== botUserId,
      );

      // Determine users to invite (new users not already in room)
      const usersToInvite = matrixUserIds.filter(
        (userId) => !filteredCurrentMembers.includes(userId),
      );

      // Determine users to remove (users no longer in channel)
      const usersToRemove = filteredCurrentMembers.filter((userId) => {
        // Don't remove virtual users unless their real counterpart is also not in the channel
        if (userId.startsWith('@odoo_')) {
          const realUserId = userId.replace('@odoo_', '@');
          return !matrixUserIds.includes(userId) && !matrixUserIds.includes(realUserId);
        }
        // For real users, remove if they're not in the channel anymore
        return !matrixUserIds.includes(userId);
      });

      console.log(
        `Channel ${channelData.id} - Current members: ${filteredCurrentMembers.length}, Required: ${matrixUserIds.length}`,
      );
      console.log(
        `Users to invite: ${usersToInvite.length}, Users to remove: ${usersToRemove.length}`,
      );

      // Invite new users (only real Matrix users)
      for (const userId of usersToInvite) {
        try {
          // Check if user exists by trying to get their profile
          const profile = await intent.getProfileInfo(userId);

          if (profile) {
            await intent.invite(existingRoomId, userId);
            console.log(`Invited ${userId} to room ${existingRoomId}`);
          }
        } catch (inviteError) {
          console.warn(
            `Skipping invite for ${userId} - user does not exist or cannot be invited:`,
            inviteError.message,
          );
        }
      }

      // Remove users who are no longer in the channel
      for (const userId of usersToRemove) {
        try {
          await intent.kick(
            existingRoomId,
            userId,
            "Removed from Odoo channel",
          );
          console.log(`Removed ${userId} from room ${existingRoomId}`);
        } catch (kickError) {
          console.error(
            `Failed to remove ${userId} from room ${existingRoomId}:`,
            kickError.message,
          );
        }
      }

      console.log(
        `Updated Matrix room ${existingRoomId} for Odoo channel ${channelData.id}`,
      );
      return existingRoomId;
    } catch (error) {
      console.error("Failed to update room:", error);
      throw error;
    }
  } else {
    // Room doesn't exist, create new room
    // Only invite real Matrix users to the new room
    const validMatrixUsers = [];

    for (const userId of matrixUserIds) {
      try {
        const profile = await intent.getProfileInfo(userId);
        if (profile) {
          validMatrixUsers.push(userId);
          console.log(`Will invite ${userId} to new room`);
        }
      } catch (error) {
        console.warn(`Skipping ${userId} - user does not exist: ${error.message}`);
      }
    }

    const roomOptions = {
      createAsClient: false,
      options: {
        name: channelData.name,
        topic: channelData.description || `Channel for ${channelData.name}`,
        preset: "private_chat",
        visibility: "private",
        invite: validMatrixUsers,
      },
    };

    try {
      const result = await intent.createRoom(roomOptions);
      CONFIG.channel_mappings[channelId] = result.room_id;
      saveConfig();
      console.log(
        `Created Matrix room ${result.room_id} for Odoo channel ${channelData.id}`,
      );
      return result.room_id;
    } catch (error) {
      console.error("Failed to create room:", error);
      throw error;
    }
  }
}

http
  .createServer(function (request, response) {
    console.log(request.method + " " + request.url);

    let body = "";
    request.on("data", function (chunk) {
      body += chunk;
    });

    request.on("end", async function () {
      const params = JSON.parse(body);
      console.log("Payload received:", params);
      if (params._model === "res.users" && params.partner_id && params.login) {
        CONFIG.user_mappings = CONFIG.user_mappings || {};

        const userId = String(params.partner_id);
        const userName = params.login.split("@")[0];

        if (CONFIG.user_mappings[userId] !== userName) {
          CONFIG.user_mappings[userId] = userName;
          saveConfig();
          console.log(`Added new user mapping: "${userId}": "${userName}"`);

          // Create corresponding Matrix user
          try {
            // Use default password that users can change later
            const matrixPassword = "doipassnha";

            await createMatrixUser(userName, matrixPassword);
            console.log(`Successfully created Matrix user: @${userName}:matrix.leonix.vn with default password 'doipassnha'`);
          } catch (error) {
            // Handle specific Matrix registration errors
            if (error.message.includes('User in use') || error.message.includes('409')) {
              console.log(`Matrix user @${userName}:matrix.leonix.vn already exists, skipping creation`);
            } else {
              console.error(`Failed to create Matrix user for ${userName}:`, error.message);
            }
            // Continue with mapping even if Matrix user creation fails
          }
        } else {
          console.log(`User mapping already exists for ID ${userId}`);
        }
      } else if (
        params._model === "discuss.channel" &&
        params.id &&
        params.name
      ) {
        await handleChannelUpdate(params);
      } else if (
        params.model === "discuss.channel" &&
        params.body &&
        params.author_id &&
        params.res_id
      ) {
        const roomId = CONFIG.channel_mappings[String(params.res_id)];
        const messageBody = stripHtml(params.body);

        // Skip if this message was recently sent from Matrix (to prevent echo/duplicates)
        if (isFromMatrix(messageBody)) {
          console.log(`Skipping message that originated from Matrix: "${messageBody}"`);
          return;
        }

        const authorName = CONFIG.user_mappings[String(params.author_id)];
        const author = authorName
          ? `@odoo_${authorName}:matrix.leonix.vn`
          : `@odoo_${params.author_id}:matrix.leonix.vn`;

        if (!roomId) {
          console.log(`No matrix room found for Odoo channel ${params.res_id}`);
        } else {
          const intent = bridge.getIntent(author);
          const content = {
            msgtype: "m.text",
            format: "org.matrix.custom.html",
            body: messageBody,
            formatted_body: params.body,
          };
          intent.sendMessage(roomId, content);
        }
      }

      response.writeHead(200, { "Content-Type": "application/json" });
      response.write(JSON.stringify({}));
      response.end();
    });
  })
  .listen(PORT, () => {
    console.log(`Odoo webhook listener started on port ${PORT}`);
  });

const {
  Cli,
  Bridge,
  AppServiceRegistration,
} = require("matrix-appservice-bridge");

new Cli({
  registrationPath: "odoo-registration.yaml",
  generateRegistration: function (reg, callback) {
    reg.setId(AppServiceRegistration.generateToken());
    reg.setHomeserverToken(AppServiceRegistration.generateToken());
    reg.setAppServiceToken(AppServiceRegistration.generateToken());
    reg.setSenderLocalpart("odoo_bot");
    reg.addRegexPattern("users", "@odoo_.*", true);
    callback(reg);
  },
  bridgeConfig: {
    schema: "odoo-config-schema.yaml",
  },
  run: function (port, config) {
    const ODOO_WEBHOOK = config.odoo_webhook;
    const channelMappings = config.channel_mappings;

    bridge = new Bridge({
      homeserverUrl: "https://matrix.leonix.vn",
      domain: "matrix.leonix.vn",
      registration: "odoo-registration.yaml",
      controller: {
        onUserQuery: function (queriedUser) {
          return {}; // auto-provision users with no additional data
        },

        onEvent: async function (request, context) {
          const event = request.getData();
          if (event.type !== "m.room.message" || !event.content) {
            return;
          }

          const odooChannelId = Object.keys(CONFIG.channel_mappings).find(
            (id) => CONFIG.channel_mappings[id] === event.room_id,
          );
          if (!odooChannelId) {
            console.log("No Odoo channel mapped for room:", event.room_id);
            return;
          }

          const matrixUserId = event.sender;
          const odooAuthorId = getOdooPartnerId(matrixUserId);

          // Handle attachments (images, files, etc.)
          if (event.content.msgtype && event.content.msgtype !== 'm.text') {
            await handleMatrixAttachment(event, odooChannelId, odooAuthorId);
            return;
          }

          // Cache the message to prevent echo when it comes back from Odoo
          addToMatrixCache(event.content.body);

          requestLib(
            {
              method: "POST",
              json: true,
              uri: ODOO_WEBHOOK,
              body: {
                res_id: Number(odooChannelId),
                body: event.content.body,
                ...(odooAuthorId && { author_id: Number(odooAuthorId) }),
              },
            },
            function (err, res) {
              if (err) {
                console.log("HTTP Error: %s", err);
              } else {
                console.log("HTTP %s", res.statusCode);
              }
            },
          );
        },
      },
    });
    console.log("Matrix-side listening on port %s", port);
    bridge.run(port);
  },
}).run();
