import Search from '@mui/icons-material/Search';
import Alert from '@mui/material/Alert';
import IconButton from '@mui/material/IconButton';
import InputAdornment from '@mui/material/InputAdornment';
import List from '@mui/material/List';
import ListItemButton from '@mui/material/ListItemButton';
import ListItemText from '@mui/material/ListItemText';
import Stack from '@mui/material/Stack';
import TextField from '@mui/material/TextField';
import Typography from '@mui/material/Typography';
import React, { type FC, type FormEvent, useCallback, useState } from 'react';

import globalize from 'lib/globalize';

import type { Transport } from '../../shared/contracts';
import { hybridApi, type LibraryItem, libraryItemLabel } from '../api';

interface ItemPickerProps {
    transport: Transport;
    userId: string;
}

/** Library search to set the group queue (logged-in members only; guests cannot browse). */
const ItemPicker: FC<ItemPickerProps> = ({ transport, userId }) => {
    const [ term, setTerm ] = useState('');
    const [ items, setItems ] = useState<LibraryItem[] | null>(null);
    const [ error, setError ] = useState<string | null>(null);

    const onSearch = useCallback((e: FormEvent) => {
        e.preventDefault();
        if (!term.trim()) return;
        setError(null);
        hybridApi.searchItems(transport, userId, term.trim())
            .then(setItems)
            .catch(err => setError(String(err?.message ?? err)));
    }, [ transport, userId, term ]);

    const onPick = useCallback((item: LibraryItem) => {
        setError(null);
        hybridApi.setQueue(transport, [ item.Id ])
            .then(() => setItems(null))
            .catch(err => setError(String(err?.message ?? err)));
    }, [ transport ]);

    return (
        <Stack spacing={1} sx={{ p: 2 }}>
            <Typography variant='subtitle2'>{globalize.translate('HybridSyncPlaySetItem')}</Typography>
            <form onSubmit={onSearch}>
                <TextField
                    size='small'
                    fullWidth
                    value={term}
                    onChange={e => setTerm(e.target.value)}
                    placeholder={globalize.translate('HybridSyncPlaySearchLibrary')}
                    slotProps={{
                        input: {
                            endAdornment: (
                                <InputAdornment position='end'>
                                    <IconButton type='submit' edge='end' aria-label={globalize.translate('HybridSyncPlaySearchLibrary')}>
                                        <Search />
                                    </IconButton>
                                </InputAdornment>
                            )
                        }
                    }}
                />
            </form>
            {error && <Alert severity='error'>{error}</Alert>}
            {items && (
                <List dense disablePadding sx={{ maxHeight: 240, overflowY: 'auto' }}>
                    {items.map(item => (
                        <ListItemButton key={item.Id} onClick={() => onPick(item)}>
                            <ListItemText primary={libraryItemLabel(item)} />
                        </ListItemButton>
                    ))}
                </List>
            )}
        </Stack>
    );
};

export default ItemPicker;
