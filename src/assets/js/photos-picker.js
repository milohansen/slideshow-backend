// Global state
let sessionId = null;
let pollInterval = null;
let pollIntervalMs = 10000; // Default 10 seconds
let longPollTimeoutMs = 60000; // Default 60 seconds

// Parse ISO 8601 duration (e.g., "PT10S" -> 10000ms)
function parseDuration(duration) {
  if (!duration) return null;
  const match = duration.match(/PT(\d+(?:\.\d+)?)([HMS])/);
  if (!match) return null;
  const value = parseFloat(match[1]);
  const unit = match[2];
  if (unit === 'H') return value * 3600000;
  if (unit === 'M') return value * 60000;
  if (unit === 'S') return value * 1000;
  return null;
}

// Initialize from page data
function initializeSession(sessionData) {
  if (sessionData) {
    sessionId = sessionData.sessionId;
    
    // Initialize polling config from session data
    if (sessionData.pollingConfig) {
      const interval = parseDuration(sessionData.pollingConfig.pollInterval);
      if (interval) pollIntervalMs = interval;
      const timeout = parseDuration(sessionData.pollingConfig.longPollTimeout);
      if (timeout) longPollTimeoutMs = timeout;
    }
    
    // Auto-start polling
    checkStatus();
    pollInterval = setInterval(checkStatus, pollIntervalMs);
  }
}

// Create picker session
function setupCreateButton() {
  const createBtn = document.getElementById("create-session-btn");
  if (createBtn) {
    createBtn.addEventListener("click", async () => {
      createBtn.disabled = true;
      createBtn.textContent = "Creating session...";

      try {
        const response = await fetch("/api/admin/photos/picker/create", {
          method: "POST",
        });

        if (!response.ok) {
          throw new Error("Failed to create session");
        }

        const data = await response.json();
        
        // Reload page with new session
        window.location.reload();
      } catch (error) {
        alert("Failed to create picker session: " + error.message);
        createBtn.disabled = false;
        createBtn.textContent = "Start Photo Selection";
      }
    });
  }
}

// Check session status
async function checkStatus() {
  if (!sessionId) return;

  try {
    const response = await fetch("/api/admin/photos/picker/" + sessionId);
    const data = await response.json();

    const statusMsg = document.getElementById("status-message");
    statusMsg.style.display = "block";

    // Check if session has expired (410 Gone or expired flag)
    if (response.status === 410 || data.expired) {
      statusMsg.className = "status-message error";
      statusMsg.textContent = "⏰ Session has expired. Please create a new session.";
      
      // Stop polling
      if (pollInterval) {
        clearInterval(pollInterval);
        pollInterval = null;
      }
      
      // Reload page to show create button
      setTimeout(() => window.location.reload(), 2000);
      return;
    }

    // Update polling config if provided
    if (data.pollingConfig) {
      const newPollInterval = parseDuration(data.pollingConfig.pollInterval);
      if (newPollInterval && newPollInterval !== pollIntervalMs) {
        pollIntervalMs = newPollInterval;
        console.log(`Updated poll interval to ${pollIntervalMs}ms`);
        // Restart polling with new interval
        if (pollInterval) {
          clearInterval(pollInterval);
          pollInterval = setInterval(checkStatus, pollIntervalMs);
        }
      }
      const newLongPollTimeout = parseDuration(data.pollingConfig.longPollTimeout);
      if (newLongPollTimeout) {
        longPollTimeoutMs = newLongPollTimeout;
      }
    }

    if (data.mediaItemsSet) {
      statusMsg.className = "status-message success";
      statusMsg.textContent = "✅ Photos have been selected! Loading preview...";
      
      // Stop polling
      if (pollInterval) {
        clearInterval(pollInterval);
        pollInterval = null;
      }

      // Load media items
      await loadMediaItems();
    } else {
      statusMsg.className = "status-message";
      statusMsg.textContent = "⏳ Waiting for photo selection... (polling every 10 seconds)";
    }
  } catch (error) {
    console.error("Failed to check status:", error);
  }
}

// Load media items
async function loadMediaItems() {
  try {
    const response = await fetch("/api/admin/photos/picker/" + sessionId + "/media");
    const data = await response.json();

    if (!data.success) {
      const statusMsg = document.getElementById("status-message");
      statusMsg.className = "status-message error";
      statusMsg.textContent = "❌ " + (data.error || "Failed to load media items");
      return;
    }

    if (data.count === 0) {
      const statusMsg = document.getElementById("status-message");
      statusMsg.className = "status-message";
      statusMsg.textContent = "No photos selected. Videos are skipped. Create a new session to select photos.";
      document.getElementById("media-preview").style.display = "none";
      return;
    }

    const grid = document.getElementById("media-grid");
    const preview = document.getElementById("media-preview");

    grid.replaceChildren();
    data.previews.forEach((url, index) => {
      const { filename, mediaFileMetadata } = data.mediaItems[index].mediaFile;
      const card = document.createElement("div");
      card.className = "media-item";
      if (url) {
        const image = document.createElement("img");
        image.src = url;
        image.alt = filename;
        card.append(image);
      } else {
        card.textContent = "Preview unavailable";
      }
      const info = document.createElement("div");
      info.className = "media-item-info";
      const name = document.createElement("div");
      name.textContent = filename;
      info.append(name, mediaFileMetadata.width + " × " + mediaFileMetadata.height);
      card.append(info);
      grid.append(card);
    });

    if (data.count > data.previews.length) {
      const more = document.createElement("div");
      more.style.cssText = "grid-column: 1/-1; text-align: center; padding: 1rem; color: #666;";
      more.textContent = "... and " + (data.count - data.previews.length) + " more photos";
      grid.append(more);
    }

    document.getElementById("status-message").textContent = data.count + (data.count === 1 ? " photo" : " photos") + " ready to import.";
    preview.style.display = "block";
  } catch (error) {
    console.error("Failed to load media items:", error);
    const statusMsg = document.getElementById("status-message");
    statusMsg.className = "status-message error";
    statusMsg.textContent = "Failed to load selected photos. Check status to retry.";
  }
}

// Check status button
function setupCheckButton() {
  const checkBtn = document.getElementById("check-status-btn");
  if (checkBtn) {
    checkBtn.addEventListener("click", () => {
      checkStatus();
      
      // Start polling at configured interval
      if (!pollInterval) {
        pollInterval = setInterval(checkStatus, pollIntervalMs);
      }
    });
  }
}

// Open picker button - creates new session if pickerUri is missing
function setupOpenPickerButton() {
  const openPickerBtn = document.getElementById("open-picker-btn");
  if (openPickerBtn) {
    openPickerBtn.addEventListener("click", async (e) => {
      e.preventDefault();
      
      const pickerUri = openPickerBtn.getAttribute('data-picker-uri');
      
      // If we have a valid pickerUri, just open it
      if (pickerUri && pickerUri !== 'null' && pickerUri !== '') {
        window.open(pickerUri, '_blank');
        return;
      }
      
      // Otherwise, create a new session first
      openPickerBtn.disabled = true;
      openPickerBtn.textContent = "Creating new session...";
      
      try {
        const response = await fetch("/api/admin/photos/picker/create", {
          method: "POST",
        });

        if (!response.ok) {
          throw new Error("Failed to create session");
        }

        const data = await response.json();
        
        // Open the newly created picker session
        if (data.pickerUri) {
          window.open(data.pickerUri, '_blank');
          // Reload page to show the new session
          setTimeout(() => window.location.reload(), 1000);
        } else {
          throw new Error("No picker URI in response");
        }
      } catch (error) {
        alert("Failed to create new session: " + error.message);
        openPickerBtn.disabled = false;
        openPickerBtn.textContent = "Open Google Photos Picker";
      }
    });
  }
}

// New session button
function setupNewSessionButton() {
  const newSessionBtn = document.getElementById("new-session-btn");
  if (newSessionBtn) {
    newSessionBtn.addEventListener("click", async () => {
      newSessionBtn.disabled = true;
      newSessionBtn.textContent = "Creating...";
      
      try {
        const response = await fetch("/api/admin/photos/picker/create", {
          method: "POST",
        });

        if (!response.ok) {
          throw new Error("Failed to create session");
        }

        // Reload page with new session
        window.location.reload();
      } catch (error) {
        alert("Failed to create new session: " + error.message);
        newSessionBtn.disabled = false;
        newSessionBtn.textContent = "Create New Session";
      }
    });
  }
}

// Ingest photos
function setupIngestButton() {
  const ingestBtn = document.getElementById("ingest-btn");
  if (ingestBtn) {
    ingestBtn.addEventListener("click", async () => {
      const progressDiv = document.getElementById("ingest-progress");
      const progressFill = document.getElementById("progress-fill");
      const progressText = document.getElementById("progress-text");

      ingestBtn.disabled = true;
      progressDiv.style.display = "block";
      progressText.textContent = "Starting import...";

      try {
        const response = await fetch("/api/admin/photos/picker/" + sessionId + "/ingest", {
          method: "POST",
        });

        if (!response.ok) {
          throw new Error("Import request returned HTTP " + response.status);
        }

        const data = await response.json();

        progressFill.style.width = "100%";
        if (data.failed > 0) {
          progressText.textContent = "Imported: " + data.ingested + ", skipped: " + data.skipped + ", failed: " + data.failed +
            ". " + data.details.find(item => item.status === "failed").message;
          ingestBtn.disabled = false;
          return;
        }
        progressText.textContent = "✅ Successfully imported " + data.ingested + " photos! (Skipped: " + data.skipped + ", Failed: " + data.failed + ")";

        // Redirect to images page after 2 seconds
        setTimeout(() => {
          window.location.href = "/images";
        }, 2000);
      } catch (error) {
        progressText.textContent = "❌ Failed to import photos: " + error.message;
        ingestBtn.disabled = false;
      }
    });
  }
}

// Initialize on page load
document.addEventListener('DOMContentLoaded', () => {
  setupCreateButton();
  setupOpenPickerButton();
  setupCheckButton();
  setupNewSessionButton();
  setupIngestButton();
  
  // Initialize session if data is provided via global var
  if (window.photosPickerSession) {
    initializeSession(window.photosPickerSession);
  }
});
