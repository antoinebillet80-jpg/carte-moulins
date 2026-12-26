import { useState, useEffect, useRef } from 'react';
import MapComponent from './MapComponent';
import './App.css';

const API_URL = import.meta.env.VITE_API_URL ?? '';

const getAuthHeaders = () => {
  const token = localStorage.getItem('authToken');
  if (token) {
    return { Authorization: `Bearer ${token}` };
  }
  return {};
};

const escapeXml = (value) =>
  String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');

const photoUrl = (id) => {
  const token = localStorage.getItem('authToken');
  return `${API_URL}/api/photo/${id}${token ? `?token=${token}` : ''}`;
};

// Réduit la photo avant envoi (2048 px max, JPEG) : évite les gros envois base64 que le serveur ne peut pas traiter.
// Si le navigateur ne sait pas lire le format (HEIC par exemple), l'image d'origine est envoyée telle quelle.
const shrinkPhoto = (dataUrl, fileName) =>
  new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      const scale = Math.min(1, 2048 / Math.max(img.width, img.height));
      const canvas = document.createElement('canvas');
      canvas.width = Math.round(img.width * scale);
      canvas.height = Math.round(img.height * scale);
      canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
      resolve({
        photoData: canvas.toDataURL('image/jpeg', 0.85),
        fileName: fileName.replace(/\.[^.]+$/, '') + '.jpg',
      });
    };
    img.onerror = () => resolve({ photoData: dataUrl, fileName });
    img.src = dataUrl;
  });

const fetchWithAuth = async (url, options = {}) => {
  const headers = { ...options.headers, ...getAuthHeaders() };
  return fetch(url, { ...options, headers });
};

function App() {
  const [points, setPoints] = useState([]);
  const [selectedPoint, setSelectedPoint] = useState(null);
  const [formData, setFormData] = useState({ name: '', desc: '', lat: '', lon: '' });
  const [user, setUser] = useState(null);
  const [loading, setLoading] = useState(false);
  const [autoSaveEnabled, setAutoSaveEnabled] = useState(false);
  const [notification, setNotification] = useState(null);
  const [confirmation, setConfirmation] = useState(null);
  const [tempMarkerPos, setTempMarkerPos] = useState(null);
  const [photos, setPhotos] = useState({});
  const [uploadingPhoto, setUploadingPhoto] = useState(false);
  const [lightbox, setLightbox] = useState(null);
  const [canEdit, setCanEdit] = useState(false);
  const [scope, setScope] = useState(null); // { all, departments: Set } ou null tant que non chargé
  const [outOfScope, setOutOfScope] = useState(null); // code du département si le point est hors périmètre
  const loadedRef = useRef(false);
  const unsavedRef = useRef(false);
  const scopeCheckRef = useRef(0);

  useEffect(() => {
    const warnIfUnsaved = (event) => {
      if (unsavedRef.current) {
        event.preventDefault();
        event.returnValue = '';
      }
    };
    window.addEventListener('beforeunload', warnIfUnsaved);
    return () => window.removeEventListener('beforeunload', warnIfUnsaved);
  }, []);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (params.get('auth') === 'success' && params.get('token')) {
      localStorage.setItem('authToken', params.get('token'));
      window.history.replaceState({}, document.title, window.location.pathname);
    }
    checkAuth();
  }, []);

  useEffect(() => {
    if (autoSaveEnabled && user && points.length > 0) {
      saveToGoogleDrive();
    }
  }, [points, photos, autoSaveEnabled, user]);

  const checkAuth = async () => {
    try {
      const res = await fetchWithAuth(`${API_URL}/api/user`);
      if (res.ok) {
        const userData = await res.json();
        setUser(userData);
        setAutoSaveEnabled(true);
      }
    } catch (error) {
      console.log('Backend non disponible');
    }
  };

  useEffect(() => {
    const initUser = async () => {
      if (user) {
        await loadFromGoogleDrive();
        await checkPermissions();
      } else {
        setCanEdit(false);
      }
    };
    initUser();
  }, [user]);

  const checkPermissions = async () => {
    try {
      const res = await fetchWithAuth(`${API_URL}/api/permissions`);
      if (res.ok) {
        const data = await res.json();
        setCanEdit(data.canEdit);
        setScope({ all: data.all, departments: new Set(data.departments) });
        console.log(`📝 Permissions vérifiées: ${data.canEdit ? 'EDIT' : 'VIEW'}`);
      } else {
        console.error('Erreur permissions:', res.status);
      }
    } catch (error) {
      console.error('Erreur en vérifiant les permissions:', error);
    }
  };

  const loadFromGoogleDrive = async () => {
    if (!user) return;
    setLoading(true);
    loadedRef.current = false;
    setPoints([]);
    setPhotos({});
    setSelectedPoint(null);
    setOutOfScope(null);
    setFormData({ name: '', desc: '', lat: '', lon: '' });
    try {
      const res = await fetchWithAuth(`${API_URL}/api/gpx`);
      if (res.status === 401) {
        expireSession();
      } else if (res.ok) {
        const gpxText = await res.text();
        parseGPX(gpxText);
      } else if (res.status === 404) {
        showNotification('Fichier GPX non trouvé sur Google Drive', 'error');
      } else if (res.status === 403) {
        showNotification('Droits d\'accès insuffisants pour accéder au fichier', 'error');
      } else {
        showNotification('Erreur en chargeant le fichier depuis Google Drive', 'error');
      }
    } catch (error) {
      console.error('Erreur en chargeant le GPX:', error);
      showNotification('Impossible de se connecter au serveur', 'error');
    }
    setLoading(false);
  };

  const parseGPX = (gpxText) => {
    try {
      const parser = new DOMParser();
      const gpxDoc = parser.parseFromString(gpxText, 'text/xml');
      if (gpxDoc.querySelector('parsererror')) {
        throw new Error('GPX invalide');
      }
      const wpts = gpxDoc.querySelectorAll('wpt');

      console.log('📍 Points trouvés dans le GPX:', wpts.length);

      const importedPoints = [];
      const importedPhotos = {};

      wpts.forEach((wpt, idx) => {
        const lat = parseFloat(wpt.getAttribute('lat'));
        const lon = parseFloat(wpt.getAttribute('lon'));
        const name = wpt.querySelector('name')?.textContent || 'Sans nom';
        const desc = wpt.querySelector('desc')?.textContent || '';

        console.log('  -', name, `(${lat}, ${lon})`);

        importedPoints.push({
          name,
          desc,
          lat,
          lon,
          color: '#384DDC',
        });

        const photosElement = wpt.querySelector('photos');
        if (photosElement) {
          const photoElements = photosElement.querySelectorAll('photo');
          if (photoElements.length > 0) {
            importedPhotos[idx] = Array.from(photoElements).map((el) => ({
              id: el.getAttribute('id'),
              name: el.textContent,
            }));
          }
        }
      });

      console.log('✅ Chargement du Drive:', importedPoints.length, 'points');
      loadedRef.current = true;
      setPoints(importedPoints);
      setPhotos(importedPhotos);
    } catch (error) {
      console.error('Erreur en parsant le GPX:', error);
      showNotification('Le fichier GPX sur Drive est illisible : aucune modification ne sera sauvegardée', 'error', 10000);
    }
  };

  const saveToGoogleDrive = async () => {
    if (!user || !loadedRef.current) return;
    unsavedRef.current = true;
    try {
      let gpx = `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" xmlns="http://www.topografix.com/GPX/1/1">
  <metadata>
    <name>Carte des Moulins</name>
  </metadata>
`;

      points.forEach((point, idx) => {
        gpx += `  <wpt lat="${point.lat}" lon="${point.lon}">
    <name>${escapeXml(point.name)}</name>
    <desc>${escapeXml(point.desc || '')}</desc>`;

        if (photos[idx] && photos[idx].length > 0) {
          gpx += `
    <photos>`;
          photos[idx].forEach((photo) => {
            gpx += `
      <photo id="${escapeXml(photo.id)}">${escapeXml(photo.name)}</photo>`;
          });
          gpx += `
    </photos>`;
        }

        gpx += `
  </wpt>
`;
      });

      gpx += '</gpx>';

      const res = await fetchWithAuth(`${API_URL}/api/gpx`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ gpx }),
      });

      if (res.status === 401) {
        expireSession();
      } else if (res.ok) {
        unsavedRef.current = false;
        console.log('✅ Sauvegardé sur Google Drive');
      } else if (res.status === 403 || res.status === 400) {
        const { error } = await res.json().catch(() => ({}));
        showAlert(`${error || 'Modification refusée'}. Les modifications refusées sont annulées.`);
        unsavedRef.current = false;
        await loadFromGoogleDrive();
      } else {
        showNotification(`Sauvegarde échouée (erreur ${res.status}) : vos dernières modifications ne sont pas enregistrées`, 'error', 10000);
      }
    } catch (error) {
      console.error('Erreur en sauvegardant:', error);
      showNotification('Sauvegarde impossible : vérifiez votre connexion. Vos dernières modifications ne sont pas enregistrées', 'error', 10000);
    }
  };

  const expireSession = () => {
    localStorage.removeItem('authToken');
    setUser(null);
    setAutoSaveEnabled(false);
    showNotification('Session expirée : reconnectez-vous pour continuer à sauvegarder', 'error', 10000);
  };

  const handleLogin = () => {
    window.location.href = `${API_URL}/auth/google`;
  };

  const handleLogout = async () => {
    try {
      await fetchWithAuth(`${API_URL}/api/logout`);
      localStorage.removeItem('authToken');
      setUser(null);
      setAutoSaveEnabled(false);
    } catch (error) {
      console.error('Erreur en se déconnectant:', error);
    }
  };

  const showNotification = (message, type = 'success', duration = 3000) => {
    setNotification({ message, type });
    setTimeout(() => setNotification(null), duration);
  };

  const showConfirmation = (message, onConfirm, onCancel) => {
    setConfirmation({ message, onConfirm, onCancel });
  };

  // Message bloquant : reste affiché jusqu'à ce que l'utilisateur clique sur OK
  const showAlert = (message) => {
    setConfirmation({ message, alertOnly: true });
  };

  const handleUploadPhoto = async (e) => {
    if (!canEdit) {
      showNotification('Vous n\'avez que les droits de lecture sur ce fichier', 'error');
      return;
    }

    if (selectedPoint === null) {
      showNotification('Sélectionne un moulin d\'abord', 'error');
      return;
    }

    const file = e.target.files[0];
    if (!file) return;

    console.log('📤 Début du téléchargement de:', file.name);
    setUploadingPhoto(true);

    try {
      const reader = new FileReader();
      reader.onload = async (event) => {
        console.log('📖 Lecture du fichier terminée');
        try {
          const photoData = event.target.result;
          const mouleName = formData.name || 'moulin';

          console.log('⬆️ Téléchargement vers le serveur...');
          const { lat, lon } = points[selectedPoint];
          const shrunk = await shrinkPhoto(photoData, file.name);
          const res = await fetchWithAuth(`${API_URL}/api/upload-photo`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              mouleName,
              photoData: shrunk.photoData,
              fileName: shrunk.fileName,
              lat,
              lon,
            }),
          });

          if (!res.ok) {
            const { error } = await res.json().catch(() => ({}));
            showNotification(error || 'Envoi de la photo impossible', 'error', 10000);
          } else {
            const photoInfo = await res.json();
            const pointIndex = selectedPoint;

            console.log('✅ Photo uploadée avec succès');
            setPhotos((prev) => ({
              ...prev,
              [pointIndex]: [
                ...(prev[pointIndex] || []),
                {
                  id: photoInfo.id,
                  name: photoInfo.name,
                  webViewLink: photoInfo.webViewLink,
                },
              ],
            }));

            showNotification('✅ Photo téléchargée!');
            e.target.value = '';
          }
        } finally {
          setUploadingPhoto(false);
          console.log('🏁 Téléchargement terminé');
        }
      };
      reader.readAsDataURL(file);
    } catch (error) {
      console.error('Erreur:', error);
      showNotification('Erreur en uploadant la photo', 'error');
      setUploadingPhoto(false);
    }
  };

  const handleDeletePhoto = (pointIndex, photoIndex) => {
    if (!canEdit) {
      showNotification('Vous n\'avez que les droits de lecture sur ce fichier', 'error');
      return;
    }

    showConfirmation('Supprimer cette photo?', () => {
      setPhotos((prev) => ({
        ...prev,
        [pointIndex]: prev[pointIndex].filter((_, idx) => idx !== photoIndex),
      }));
      showNotification('🗑️ Photo supprimée');
    });
  };

  const openLightbox = (pointIndex, photoIndex) => {
    setLightbox({ pointIndex, photoIndex });
  };

  const closeLightbox = () => {
    setLightbox(null);
  };

  const goToPreviousPhoto = () => {
    if (!lightbox) return;
    const { pointIndex, photoIndex } = lightbox;
    const maxIndex = photos[pointIndex].length - 1;
    const newIndex = photoIndex === 0 ? maxIndex : photoIndex - 1;
    setLightbox({ pointIndex, photoIndex: newIndex });
  };

  const goToNextPhoto = () => {
    if (!lightbox) return;
    const { pointIndex, photoIndex } = lightbox;
    const maxIndex = photos[pointIndex].length - 1;
    const newIndex = photoIndex === maxIndex ? 0 : photoIndex + 1;
    setLightbox({ pointIndex, photoIndex: newIndex });
  };

  // Département d'un point (même source que le serveur). Renvoie null si indéterminé.
  const departmentAt = async (lat, lon) => {
    const params = new URLSearchParams({ lat: String(lat), lon: String(lon), fields: 'departement', format: 'json' });
    const res = await fetch(`https://geo.api.gouv.fr/communes?${params}`);
    if (!res.ok) return null;
    const communes = await res.json();
    return communes[0]?.departement?.code ?? null;
  };

  // Verrouille le formulaire dès qu'un point est hors des départements de l'utilisateur.
  // Indicatif seulement : le serveur refuse de toute façon l'enregistrement.
  const checkScope = async (lat, lon) => {
    const requestId = ++scopeCheckRef.current;
    setOutOfScope(null);
    if (!canEdit || !scope || scope.all || !Number.isFinite(lat) || !Number.isFinite(lon)) return;

    const department = await departmentAt(lat, lon).catch(() => null);
    if (requestId !== scopeCheckRef.current) return; // réponse périmée
    if (department && !scope.departments.has(department)) {
      setOutOfScope(department);
    }
  };

  const handleMapClick = (latlng) => {
    setTempMarkerPos({ lat: latlng.lat, lon: latlng.lng });
    setFormData({
      name: '',
      desc: '',
      lat: latlng.lat.toFixed(6),
      lon: latlng.lng.toFixed(6),
    });
    setSelectedPoint(null);
    checkScope(latlng.lat, latlng.lng);
  };

  const handleClearTemp = () => {
    scopeCheckRef.current++;
    setOutOfScope(null);
    setTempMarkerPos(null);
    setFormData({ name: '', desc: '', lat: '', lon: '' });
  };

  const outOfScopeMessage = `Ce moulin se trouve hors de vos départements (dép. ${outOfScope}). Modification impossible.`;

  const handleAddPoint = () => {
    if (!canEdit) {
      showNotification('Vous n\'avez que les droits de lecture sur ce fichier', 'error');
      return;
    }
    if (outOfScope) {
      showAlert(outOfScopeMessage);
      return;
    }

    if (!formData.name || !formData.lat || !formData.lon) {
      showNotification('Remplis le nom et les coordonnées', 'error');
      return;
    }

    const isModifying = selectedPoint !== null;
    const message = isModifying
      ? `Modifier "${formData.name}" ?`
      : `Ajouter "${formData.name}" ?`;

    showConfirmation(message, () => {
      const newPoint = {
        name: formData.name,
        desc: formData.desc,
        lat: parseFloat(formData.lat),
        lon: parseFloat(formData.lon),
      };

      if (isModifying) {
        const updatedPoints = [...points];
        updatedPoints[selectedPoint] = newPoint;
        setPoints(updatedPoints);
        showNotification('✅ Moulin modifié avec succès!');
      } else {
        setPoints([...points, newPoint]);
        showNotification('✅ Moulin ajouté avec succès!');
      }

      setFormData({ name: '', desc: '', lat: '', lon: '' });
      setSelectedPoint(null);
      setTempMarkerPos(null);
      setOutOfScope(null);
    });
  };

  const handleSelectPoint = (idx) => {
    setSelectedPoint(idx);
    setFormData({
      name: points[idx].name,
      desc: points[idx].desc || '',
      lat: points[idx].lat,
      lon: points[idx].lon,
    });
    checkScope(points[idx].lat, points[idx].lon);
  };

  const handleDeletePoint = () => {
    if (!canEdit) {
      showNotification('Vous n\'avez que les droits de lecture sur ce fichier', 'error');
      return;
    }
    if (outOfScope) {
      showAlert(outOfScopeMessage);
      return;
    }

    if (selectedPoint !== null) {
      const deletedName = points[selectedPoint].name;
      showConfirmation(`Supprimer "${deletedName}" ?`, () => {
        setPoints(points.filter((_, idx) => idx !== selectedPoint));
        setSelectedPoint(null);
        setFormData({ name: '', desc: '', lat: '', lon: '' });
        showNotification(`🗑️ ${deletedName} supprimé`);
      });
    }
  };


  return (
    <div className="app-container">
      {confirmation && (
        <div className="modal-overlay">
          <div className="modal">
            <p className="modal-message">{confirmation.message}</p>
            {confirmation.alertOnly ? (
              <div className="modal-buttons">
                <button className="btn-confirm" onClick={() => setConfirmation(null)}>
                  OK
                </button>
              </div>
            ) : (
              <div className="modal-buttons">
                <button
                  className="btn-cancel"
                  onClick={() => {
                    confirmation.onCancel?.();
                    setConfirmation(null);
                  }}
                >
                  Annuler
                </button>
                <button
                  className="btn-confirm"
                  onClick={() => {
                    confirmation.onConfirm();
                    setConfirmation(null);
                  }}
                >
                  Confirmer
                </button>
              </div>
            )}
          </div>
        </div>
      )}

      {lightbox && photos[lightbox.pointIndex] && (
        <div className="lightbox-overlay" onClick={closeLightbox}>
          <div className="lightbox-container" onClick={(e) => e.stopPropagation()}>
            <button className="btn-close-lightbox" onClick={closeLightbox}>
              ✕
            </button>

            <button
              className="btn-nav-lightbox btn-prev"
              onClick={goToPreviousPhoto}
              title="Photo précédente"
            >
              ❮
            </button>

            <div className="lightbox-image-container">
              <img
                src={photoUrl(photos[lightbox.pointIndex][lightbox.photoIndex].id)}
                alt="Photo agrandie"
              />
            </div>

            <button
              className="btn-nav-lightbox btn-next"
              onClick={goToNextPhoto}
              title="Photo suivante"
            >
              ❯
            </button>

            <div className="lightbox-info">
              {lightbox.photoIndex + 1} / {photos[lightbox.pointIndex].length}
            </div>
          </div>
        </div>
      )}

      {notification && (
        <div className={`notification notification-${notification.type}`}>
          {notification.message}
        </div>
      )}

      <div className="map-container">
        <MapComponent
          points={points}
          onMapClick={handleMapClick}
          selectedPoint={selectedPoint}
          onPointClick={handleSelectPoint}
          tempMarkerPos={canEdit ? tempMarkerPos : null}
          onClearTemp={handleClearTemp}
        />
      </div>

      <div className="sidebar">
        <div className="header-section">
          <div className="header-top">
            <h1>Carte des Moulins</h1>
            {user ? (
              <button onClick={handleLogout} className="btn-logout-compact" title={user.email}>
                Déconnexion
              </button>
            ) : (
              <button onClick={handleLogin} className="btn-login-compact">
                Connexion Google
              </button>
            )}
          </div>
        </div>

        <div className="form-section">
          <h2>{selectedPoint !== null ? 'Modifier' : 'Ajouter'} un point</h2>

          {outOfScope && (
            <p style={{ color: '#b00020', margin: '0 0 8px' }}>
              Ce point est hors de vos départements (dép. {outOfScope}). Vous ne pouvez pas le modifier.
            </p>
          )}

          <input
            type="text"
            placeholder="Nom du moulin"
            value={formData.name}
            onChange={(e) => setFormData({ ...formData, name: e.target.value })}
            disabled={!canEdit || outOfScope !== null}
            readOnly={!canEdit || outOfScope !== null}
          />

          <textarea
            placeholder="Description"
            value={formData.desc}
            onChange={(e) => setFormData({ ...formData, desc: e.target.value })}
            disabled={!canEdit || outOfScope !== null}
            readOnly={!canEdit || outOfScope !== null}
          />

          <div className="coord-group">
            <input
              type="number"
              placeholder="Latitude"
              value={formData.lat}
              onChange={(e) => setFormData({ ...formData, lat: e.target.value })}
              onBlur={() => checkScope(parseFloat(formData.lat), parseFloat(formData.lon))}
              step="0.000001"
              disabled={!canEdit || outOfScope !== null}
              readOnly={!canEdit || outOfScope !== null}
            />
            <input
              type="number"
              placeholder="Longitude"
              value={formData.lon}
              onChange={(e) => setFormData({ ...formData, lon: e.target.value })}
              onBlur={() => checkScope(parseFloat(formData.lat), parseFloat(formData.lon))}
              step="0.000001"
              disabled={!canEdit || outOfScope !== null}
              readOnly={!canEdit || outOfScope !== null}
            />
          </div>

          <div className="photos-section">
            <h3>📸 Photos</h3>
            {selectedPoint !== null ? (
              <>
                {canEdit && (
                  <label
                    className="file-input-label"
                    style={{ opacity: uploadingPhoto ? 0.6 : 1, cursor: uploadingPhoto ? 'not-allowed' : 'pointer' }}
                  >
                    {uploadingPhoto ? (
                      <>
                        <div className="upload-spinner"></div>
                        Téléchargement en cours...
                      </>
                    ) : (
                      <>
                        📤 Charger une photo
                      </>
                    )}
                    <input
                      type="file"
                      accept="image/*"
                      onChange={handleUploadPhoto}
                      disabled={uploadingPhoto}
                      style={{ cursor: uploadingPhoto ? 'not-allowed' : 'pointer' }}
                    />
                  </label>
                )}

                {photos[selectedPoint] && photos[selectedPoint].length > 0 && (
                  <div className="photos-gallery">
                    {photos[selectedPoint].map((photo, idx) => (
                      <div key={idx} className="photo-item">
                        <div
                          className="photo-preview"
                          onClick={() => openLightbox(selectedPoint, idx)}
                          style={{ cursor: 'pointer' }}
                        >
                          <img
                            src={photoUrl(photo.id)}
                            alt={photo.name}
                          />
                        </div>
                        {canEdit && (
                          <button
                            onClick={() => handleDeletePhoto(selectedPoint, idx)}
                            className="btn-delete-photo"
                            title="Supprimer"
                          >
                            ❌
                          </button>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </>
            ) : (
              <p className="no-selection">Sélectionne un moulin pour ajouter des photos</p>
            )}
          </div>

          {canEdit && (
            <div className="button-group">
              <button
                onClick={handleAddPoint}
                className="btn-primary"
              >
                {selectedPoint !== null ? '💾 Modifier' : '➕ Ajouter'}
              </button>
              {selectedPoint !== null && (
                <button
                  onClick={handleDeletePoint}
                  className="btn-danger"
                >
                  🗑️ Supprimer
                </button>
              )}
            </div>
          )}
        </div>

        <div className="points-list">
          <h3>Points ({points.length})</h3>
          <div className="list">
            {points.map((point, idx) => (
              <div
                key={idx}
                className={`point-item ${selectedPoint === idx ? 'active' : ''}`}
                onClick={() => handleSelectPoint(idx)}
              >
                <div
                  className="point-color"
                  style={{ backgroundColor: point.color }}
                ></div>
                <div className="point-info">
                  <strong>{point.name}</strong>
                  <small>{point.lat.toFixed(4)}, {point.lon.toFixed(4)}</small>
                </div>
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}

export default App;
