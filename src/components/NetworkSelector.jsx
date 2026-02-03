const { ipcRenderer } = require('electron');

function NetworkSelector({ selectedInterface, onSelect, isOpen, onClose }) {
    const [interfaces, setInterfaces] = React.useState([]);
    const [loading, setLoading] = React.useState(true);

    React.useEffect(() => {
        if (isOpen) {
            loadNetworkInterfaces();
        }
    }, [isOpen]);

    const loadNetworkInterfaces = async () => {
        setLoading(true);
        try {
            // Get network interfaces from Electron main process
            const ifaces = await ipcRenderer.invoke('get-network-interfaces');
            setInterfaces(ifaces || []);
        } catch (error) {
            console.error('Failed to load network interfaces:', error);
            setInterfaces([]);
        } finally {
            setLoading(false);
        }
    };

    const handleSelect = (iface) => {
        if (onSelect) {
            onSelect(iface);
        }
        if (onClose) {
            onClose();
        }
    };

    if (!isOpen) return null;

    return (
        <div className="modal-overlay" onClick={onClose}>
            <div className="modal-content network-selector-modal" onClick={(e) => e.stopPropagation()}>
                <div className="modal-header">
                    <h2>Configure Network Interface</h2>
                    <button className="modal-close" onClick={onClose}>×</button>
                </div>

                <div className="modal-body">
                    <p className="network-selector-description">
                        Select the network interface that Production AIO will use to communicate with church equipment.
                        This is important when you're connected to multiple networks.
                    </p>

                    {loading ? (
                        <div className="loading-state">Loading network interfaces...</div>
                    ) : interfaces.length === 0 ? (
                        <div className="no-interfaces">
                            <p>No network interfaces found.</p>
                        </div>
                    ) : (
                        <div className="network-interfaces-list">
                            {interfaces.map((iface, idx) => {
                                const isSelected = selectedInterface && 
                                    selectedInterface.name === iface.name;
                                const hasAddress = iface.addresses && iface.addresses.length > 0;
                                const primaryAddress = hasAddress ? iface.addresses[0].address : 'No Address';
                                
                                return (
                                    <div
                                        key={idx}
                                        className={`network-interface-item ${isSelected ? 'selected' : ''} ${!iface.internal ? 'external' : ''}`}
                                        onClick={() => handleSelect(iface)}
                                    >
                                        <div className="interface-icon" aria-hidden="true">
                                            {iface.internal ? 'LAN' : 'NET'}
                                        </div>
                                        <div className="interface-info">
                                            <div className="interface-name">
                                                {iface.name}
                                                {iface.internal && <span className="internal-badge">Internal</span>}
                                            </div>
                                            <div className="interface-details">
                                                <div className="interface-ip">IP: {primaryAddress}</div>
                                                {iface.mac && (
                                                    <div className="interface-mac">MAC: {iface.mac}</div>
                                                )}
                                            </div>
                                        </div>
                                        {isSelected && (
                                            <div className="selected-indicator">&#10003;</div>
                                        )}
                                    </div>
                                );
                            })}
                        </div>
                    )}

                    {selectedInterface && (
                        <div className="selected-interface-info">
                            <strong>Selected:</strong> {selectedInterface.name} ({selectedInterface.addresses?.[0]?.address || 'No IP'})
                        </div>
                    )}
                </div>

                <div className="modal-footer">
                    <button className="btn-secondary" onClick={onClose}>
                        Cancel
                    </button>
                    <button className="btn-primary" onClick={onClose}>
                        OK
                    </button>
                </div>
            </div>
        </div>
    );
}
